#!/usr/bin/env python3
"""lw: the file mailbox and run-state CLI of lanewright (Python reference implementation).

The plugin runs the Node CLI (cli/lw.mjs; cli/lw.py only forwards to it). This copy is kept for
the tests only (tests/_cli.py runs it by default) until the Python CLI is removed.

Workflow agents cannot spawn subagents or talk to each other, and a Workflow script cannot touch
the filesystem. Every hand-off of a lanewright run therefore goes through this CLI: lane
mailboxes (implementation agent <-> review agent), the helper and merge request queues served by
the broker workflows, lane state for resume, the cross-track lock and the wave barrier, lane
worktrees, and the compact PR-state and CI-wait commands of the merge agent.

All output is one JSON object on stdout. Waits poll every POLL seconds and are capped so one call
fits in a 10-minute Bash tool timeout.

Configuration comes from a resolved profile (see `lw profile`):
  lw --state <state dir> <command> ...     reads <state dir>/profile.json
The state dir holds one directory per run: <state dir>/<run>/.
"""

import argparse
import contextlib
import subprocess
import re
import signal
import shlex
import fcntl
import hashlib
import json
import os
import sys
import time
import uuid
from pathlib import Path

POLL = float(os.environ.get("LW_POLL", "3"))
MAX_WAIT = 570
BROKER_STALE_SEC = 60 * 60
TAKEN_MAX_SEC = 4 * 60 * 60
TERMINAL_STATUSES = {"merged", "no_change", "blocked", "unresolved", "stalled", "merge_blocked", "failed", "skipped", "stopped",
                     "awaiting_owner", "ready"}
NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}")
SLUG_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,47}")
REPO_RE = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
# A safe branch name for git; a profile's branchPattern can narrow it further.
BRANCH_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,31}(/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,2}")
_STOP_RUN = None  # set by main(): every JSON output of a stopping run carries "stop": true


INTEGRATE_MODES = ("squash", "pr-only", "local")
GATE_KINDS = ("ci", "threads", "local", "owner-approval")


def normalize_gates(gates, integrate="squash"):
    """The profile's gate list with names filled in; default: CI only (none in local mode)."""
    if gates is None:
        return [] if integrate == "local" else [{"name": "ci", "kind": "ci"}]
    res = []
    for g in gates:
        g = {"kind": g} if isinstance(g, str) else dict(g)
        g.setdefault("name", g.get("kind"))
        res.append(g)
    return res


class Config:
    """The resolved profile of the run's project; set by main() from --state (or LW_STATE)."""

    state = None          # Path: the state dir; runs live in state/<run>
    repo = None           # Path: the primary checkout lane worktrees are cut from
    gh_repo = ""          # owner/name on GitHub
    base = "main"         # the branch lanes start from and merge into
    worktrees = None      # Path: where lane and review worktrees live
    branch = "wf/{slug}"  # a lane's default branch
    branch_pattern = None
    required_checks = ()  # check-run names CI must report green before a merge
    worktree_setup = ""   # shell command run in a newly created worktree
    worktree_setup_wait = 0  # seconds one worktree call waits for the setup (0: 480)
    helper_types = ()     # helper request types the helper broker serves
    integrate = "squash"  # squash | pr-only | local (a plan's "integrate" wins for its run)
    gates_raw = None      # the profile's gates as written; None: the default for the run's mode

    @classmethod
    def load(cls, state):
        cls.state = Path(state).resolve()
        prof = read_json(cls.state / "profile.json", None)
        if prof is None:
            return
        cls.repo = Path(prof["root"])
        cls.gh_repo = prof.get("repo", "")
        cls.base = prof.get("base", "main")
        cls.worktrees = Path(prof.get("worktrees") or f"{prof['root']}-worktrees")
        cls.branch = prof.get("branch", "wf/{slug}")
        cls.branch_pattern = re.compile(prof["branchPattern"]) if prof.get("branchPattern") else None
        cls.required_checks = tuple(prof.get("requiredChecks") or ())
        cls.worktree_setup = prof.get("worktreeSetup") or ""
        w = prof.get("worktreeSetupWait")
        cls.worktree_setup_wait = float(w) if isinstance(w, (int, float)) and not isinstance(w, bool) and w > 0 else 0
        cls.helper_types = tuple(sorted((prof.get("helpers") or {}).keys()))
        cls.integrate = prof.get("integrate", "squash")
        cls.gates_raw = prof.get("gates")

    @classmethod
    def need_repo(cls):
        if cls.repo is None:
            raise SystemExit(f"no profile.json in {cls.state}: run `lw profile --write` first")
        return cls.repo


def now():
    return time.time()


def out(obj):
    if _STOP_RUN and isinstance(obj, dict) and "stop" not in obj and stop_requested(_STOP_RUN):
        obj = dict(obj, stop=True)
    json.dump(obj, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")


def check(value, pattern, what):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise SystemExit(f"bad {what}: {value!r}")
    return value


def run_dir(run):
    check(run, NAME_RE, "run id")
    d = Config.state / run
    d.mkdir(parents=True, exist_ok=True)
    return d


def lane_dir(run, lane):
    check(lane, SLUG_RE, "lane slug")
    d = run_dir(run) / "lanes" / lane
    d.mkdir(parents=True, exist_ok=True)
    return d


def write_atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def read_json(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


@contextlib.contextmanager
def flock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def parse_value(v):
    try:
        return json.loads(v)
    except json.JSONDecodeError:
        return v


def parse_sets(pairs):
    res = {}
    for p in pairs or []:
        if "=" not in p:
            raise SystemExit(f"--set wants key=value, got {p!r}")
        k, v = p.split("=", 1)
        res[k] = parse_value(v)
    return res


def parse_data(raw):
    if raw is None:
        return {}
    if raw == "-":
        raw = sys.stdin.read()
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        raise SystemExit(f"--data is not JSON: {e}")
    if not isinstance(data, dict):
        raise SystemExit("--data must be a JSON object")
    return data


def update_state(run, lane, changes):
    ld = lane_dir(run, lane)
    with flock(ld / ".state.lock"):
        st = read_json(ld / "state.json", {"lane": lane})
        st.update(changes)
        st["updated"] = round(now())
        write_atomic(ld / "state.json", json.dumps(st, indent=1, sort_keys=True))
    return st


def wait_secs(v):
    return max(0.0, min(float(v), MAX_WAIT))


def stop_requested(run):
    return (run_dir(run) / "STOP").exists()


def stop_banner(paths):
    """'### STOP ...' when a path lies in a lane worktree of a run that is stopping, else ''.

    Lets tools an agent runs anyway (heavy, look.py) carry the stop signal, so
    no agent spends a turn of its own checking for it.
    """
    root = Config.state
    stopping = [d for d in root.glob("*/STOP")]
    if not stopping:
        return ""
    want = [os.path.realpath(p) for p in paths if p]
    for stop in stopping:
        for st in stop.parent.glob("lanes/*/state.json"):
            wt = read_json(st, {}).get("worktree")
            if not wt:
                continue
            for cand in (wt, str(Path(wt).parent / ("review-" + st.parent.name))):
                c = os.path.realpath(cand)
                if any(w == c or w.startswith(c + os.sep) for w in want):
                    return f"### STOP: run {stop.parent.name} is stopping. Update your worklog, push nothing more, and return status stopped."
    return ""


# ---- lane mailboxes -------------------------------------------------------

def box_dir(run, lane, box):
    check(box, NAME_RE, "box name")
    d = lane_dir(run, lane) / "box" / box
    d.mkdir(parents=True, exist_ok=True)
    return d


def cmd_send(a):
    bd = box_dir(a.run, a.lane, a.box)
    data = parse_data(a.data)
    with flock(bd / ".seq.lock"):
        if a.once:
            # The box's newest message is already of this kind (e.g. the reviewer sent its own
            # final): sending another would leave a stale duplicate for a later run to read.
            last = sorted(bd.glob("[0-9]*.json"))
            if last and (read_json(last[-1], {}) or {}).get("kind") == a.kind:
                sets = parse_sets(a.set)
                if sets:
                    update_state(a.run, a.lane, sets)
                out({"skipped": True, "reason": f"the newest message is already a {a.kind}"})
                return
        seq = read_json(bd / ".seq", 0) + 1
        msg = {"seq": seq, "kind": a.kind, "data": data, "ts": round(now())}
        write_atomic(bd / f"{seq:06d}.json", json.dumps(msg, ensure_ascii=False))
        write_atomic(bd / ".seq", str(seq))
    sets = parse_sets(a.set)
    if sets:
        update_state(a.run, a.lane, sets)
    out({"seq": seq})


def pending_messages(bd, after):
    msgs = []
    for p in sorted(bd.glob("[0-9]*.json")):
        m = read_json(p, None)
        if m and m["seq"] > after:
            msgs.append(m)
    return msgs


def cmd_recv(a):
    bd = box_dir(a.run, a.lane, a.box)
    cursor_file = bd / ".cursor"
    deadline = now() + wait_secs(a.wait)
    while True:
        after = a.after if a.after is not None else read_json(cursor_file, 0)
        msgs = pending_messages(bd, after)
        if msgs:
            if a.after is None and not a.peek:
                write_atomic(cursor_file, str(msgs[-1]["seq"]))
            out({"messages": msgs, "timeout": False})
            return
        if stop_requested(a.run):
            out({"messages": [], "timeout": False, "stop": True})
            return
        if now() >= deadline:
            out({"messages": [], "timeout": True})
            return
        time.sleep(POLL)


def cmd_drain(a):
    """Discard unconsumed messages: all of them, or only the given kinds (leaving the rest queued).

    --history also retires messages of those kinds that were already read, so `send --once` no
    longer takes an earlier run's final for a duplicate of the next one.
    """
    bd = box_dir(a.run, a.lane, a.box)
    kinds = {k for k in (a.kinds or "").split(",") if k}
    after = 0 if a.history else read_json(bd / ".cursor", 0)
    n = 0
    for m in pending_messages(bd, after):
        if not kinds or m["kind"] in kinds:
            p = bd / f"{m['seq']:06d}.json"
            os.replace(p, p.with_suffix(".drained"))
            n += 1
    out({"drained": n})


# ---- lane state -----------------------------------------------------------

def cmd_state(a):
    sets = parse_sets(a.set)
    if sets:
        out(update_state(a.run, a.lane, sets))
    else:
        out(read_json(lane_dir(a.run, a.lane) / "state.json", {"lane": a.lane}))


def all_states(run):
    res = {}
    for sd in sorted((run_dir(run) / "lanes").glob("*/state.json")):
        st = read_json(sd, None)
        if st:
            res[sd.parent.name] = st
    return res


def status_line(slug, st):
    return "|".join(
        str(x if x is not None else "")
        for x in (slug, st.get("status", "active"), st.get("stage", ""), st.get("pr", ""), st.get("round", ""))
    )


def cmd_status(a):
    states = all_states(a.run)
    out({"lines": [status_line(k, v) for k, v in states.items()]})


# ---- helper requests (broker) ---------------------------------------------

def req_dir(run, sub):
    d = run_dir(run) / "requests" / sub
    d.mkdir(parents=True, exist_ok=True)
    return d


BROKERS = ("helper", "merge")


def broker_types(broker):
    return ("merge",) if broker == "merge" else Config.helper_types


def broker_of(req_type):
    return "merge" if req_type == "merge" else "helper"


def broker_alive(run, broker):
    p = run_dir(run) / f"broker-{broker}.alive"
    try:
        return now() - p.stat().st_mtime < BROKER_STALE_SEC
    except FileNotFoundError:
        return False


def answer_path(run, rid):
    check(rid, ID_RE, "request id")
    return run_dir(run) / "answers" / f"{rid}.md"


def taken_recently(run, rid):
    p = req_dir(run, "taken") / f"{rid}.json"
    try:
        return now() - p.stat().st_mtime < TAKEN_MAX_SEC
    except FileNotFoundError:
        return False


def wait_answer(run, rid, secs, broker):
    deadline = now() + wait_secs(secs)
    p = answer_path(run, rid)
    while True:
        if p.exists():
            return {"id": rid, "answer": p.read_text(encoding="utf-8")}
        if stop_requested(run):
            return {"id": rid, "stop": True}
        if not broker_alive(run, broker) and not taken_recently(run, rid):
            return {"id": rid, "error": f"{broker} broker not running"}
        if now() >= deadline:
            return {"id": rid, "pending": True}
        time.sleep(POLL)


def cmd_ask(a):
    allowed = Config.helper_types + ("merge",)
    if a.type not in allowed:
        raise SystemExit("type must be one of " + ", ".join(allowed))
    question = a.question if a.question != "-" else sys.stdin.read()
    if not question.strip():
        raise SystemExit("empty question")
    lane, _, role = a.sender.partition("/")
    check(lane, SLUG_RE, "--from lane")
    check(role, NAME_RE, "--from role")
    broker = broker_of(a.type)
    if not broker_alive(a.run, broker):
        out({"error": f"{broker} broker not running"})
        return
    rid = f"{lane}-{role}-{uuid.uuid4().hex[:8]}"
    req = {"id": rid, "type": a.type, "from": a.sender, "question": question,
           "worktree": a.worktree or "", "ts": round(now())}
    write_atomic(req_dir(a.run, "new") / f"{rid}.json", json.dumps(req, ensure_ascii=False))
    if a.nowait:
        out({"id": rid, "pending": True})
        return
    out(wait_answer(a.run, rid, a.wait, broker))


def cmd_answer_wait(a):
    check(a.id, ID_RE, "request id")
    req = read_json(req_dir(a.run, "taken") / f"{a.id}.json", None) or read_json(req_dir(a.run, "new") / f"{a.id}.json", {})
    out(wait_answer(a.run, a.id, a.wait, broker_of(req.get("type"))))


def cmd_answer(a):
    text = sys.stdin.read() if a.text in (None, "-") else a.text
    write_atomic(answer_path(a.run, a.id), text)
    out({"id": a.id, "written": True})


def track_dir(run, epoch):
    d = run_dir(run) / "tracks" / check(epoch, NAME_RE, "epoch")
    d.mkdir(parents=True, exist_ok=True)
    return d


def tracks_finished(run, epoch, tracks):
    return all((track_dir(run, epoch) / f"{check(t, NAME_RE, 'track')}.finished").exists() for t in tracks)


def dropped_answer(req_type):
    if req_type == "merge":
        return json.dumps({"status": "retry", "merge_sha": "", "file": "", "head": "",
                           "notes": "orphaned merge request dropped after a broker restart; ask again"})
    return "ERROR: this request was dropped after a broker restart. Ask again, or research inline."


def requeue_orphans(run, types):
    """Put back requests an earlier broker instance took but never answered (it crashed or was relaunched)."""
    n = 0
    for p in sorted(req_dir(run, "taken").glob("*.json")):
        ev = read_json(p, None)
        if not ev or ev.get("type") not in types or answer_path(run, ev["id"]).exists():
            continue
        lane = ev.get("from", "").partition("/")[0]
        st = read_json(run_dir(run) / "lanes" / lane / "state.json", {}) if SLUG_RE.fullmatch(lane) else {}
        if now() - ev.get("ts", 0) > TAKEN_MAX_SEC or st.get("status") in TERMINAL_STATUSES:
            # Too old to re-run, or its lane had ended. Close it with an answer so a requester
            # that is still (or again) waiting on this id asks afresh instead of waiting forever.
            write_atomic(answer_path(run, ev["id"]), dropped_answer(ev["type"]))
            continue
        try:
            os.replace(p, req_dir(run, "new") / p.name)
            n += 1
        except FileNotFoundError:
            pass
    return n


def delivery_ledger(run, broker):
    return run_dir(run) / "requests" / f"delivered-{broker}.json"


def requeue_unacked(run, broker, acked):
    """Put back requests a take delivered that the workflow says it never received.

    A poller agent can run `take`, receive events and still report none (a merge request then
    sits taken and unanswered while its lane waits). The workflow passes the ids it did receive
    with --ack; every other id an earlier take delivered, and that has no answer yet, goes back
    to new/ so this take serves it again.
    """
    ledger = delivery_ledger(run, broker)
    n = 0
    for rid in read_json(ledger, []):
        if not isinstance(rid, str) or not ID_RE.fullmatch(rid) or rid in acked or answer_path(run, rid).exists():
            continue
        try:
            os.replace(req_dir(run, "taken") / f"{rid}.json", req_dir(run, "new") / f"{rid}.json")
            n += 1
        except FileNotFoundError:
            pass
    write_atomic(ledger, "[]")
    return n


def cmd_take(a):
    tracks = [t for t in (a.tracks or "").split(",") if t]
    types = broker_types(a.broker)
    ledger = delivery_ledger(a.run, a.broker)
    if a.requeue:
        # A new broker instance re-serves every unanswered request, so earlier deliveries are moot.
        requeued = requeue_orphans(a.run, types)
        write_atomic(ledger, "[]")
    elif a.ack is not None:
        requeued = requeue_unacked(a.run, a.broker, {x for x in a.ack.split(",") if x and x != "-"})
    else:
        requeued = 0
    # Requests the workflow received but could not answer (its deliver agent failed): served again.
    for rid in [x for x in (a.requeue_ids or "").split(",") if x and x != "-"]:
        if ID_RE.fullmatch(rid) and not answer_path(a.run, rid).exists():
            try:
                os.replace(req_dir(a.run, "taken") / f"{rid}.json", req_dir(a.run, "new") / f"{rid}.json")
                requeued += 1
            except FileNotFoundError:
                pass
    alive = run_dir(a.run) / f"broker-{a.broker}.alive"
    deadline = now() + wait_secs(a.wait)
    while True:
        alive.touch()
        events = []
        for p in sorted(req_dir(a.run, "new").glob("*.json")):
            ev = read_json(p, None)
            if not ev or ev.get("type") not in types:
                continue
            try:
                os.replace(p, req_dir(a.run, "taken") / p.name)
            except FileNotFoundError:
                continue  # another broker of this kind took it first
            events.append({"id": ev["id"], "type": ev["type"], "from": ev["from"],
                           "worktree": ev.get("worktree", ""), "question": ev["question"]})
        if events:
            write_atomic(ledger, json.dumps(read_json(ledger, []) + [e["id"] for e in events]))
            out({"events": events, "timeout": False, "stop": False, "requeued": requeued})
            return
        if stop_requested(a.run) or (tracks and tracks_finished(a.run, a.epoch, tracks)):
            out({"events": [], "timeout": False, "stop": True})
            return
        if now() >= deadline:
            out({"events": [], "timeout": True, "stop": False})
            return
        time.sleep(POLL)


def cmd_request(a):
    check(a.id, ID_RE, "request id")
    p = req_dir(a.run, "taken") / f"{a.id}.json"
    if not p.exists():
        p = req_dir(a.run, "new") / f"{a.id}.json"
    out(read_json(p, {"error": "no such request"}))


# ---- merge lock -----------------------------------------------------------

def cmd_lock(a):
    check(a.name, NAME_RE, "lock name")
    ld = run_dir(a.run) / "locks"
    ld.mkdir(parents=True, exist_ok=True)
    owner_file = ld / f"{a.name}.json"
    with flock(ld / f".{a.name}.lock"):
        cur = read_json(owner_file, None)
    if a.action == "release":
        with flock(ld / f".{a.name}.lock"):
            cur = read_json(owner_file, None)
            if cur and (cur["owner"] == a.owner or a.force):
                owner_file.unlink()
                out({"released": True})
            else:
                out({"released": False, "holder": cur})
        return
    deadline = now() + wait_secs(a.wait)
    while True:
        with flock(ld / f".{a.name}.lock"):
            cur = read_json(owner_file, None)
            stale = cur and now() - cur["ts"] >= a.stale_min * 60
            if not cur or stale or cur["owner"] == a.owner:
                write_atomic(owner_file, json.dumps({"owner": a.owner, "ts": now()}))
                out({"acquired": True, "stole_from": cur["owner"] if stale and cur["owner"] != a.owner else None})
                return
        if now() >= deadline:
            out({"acquired": False, "holder": cur})
            return
        time.sleep(POLL)


# ---- waves ----------------------------------------------------------------

def cmd_barrier(a):
    tracks = [check(t, NAME_RE, "track") for t in a.tracks.split(",") if t]
    check(a.track, NAME_RE, "track")
    check(a.wave, NAME_RE, "wave")
    td = track_dir(a.run, a.epoch)
    (td / f"{a.track}.wave-{a.wave}.done").touch()
    deadline = now() + wait_secs(a.wait)
    while True:
        if all((td / f"{t}.wave-{a.wave}.done").exists() for t in tracks):
            states = all_states(a.run)
            out({"passed": True, "lines": [status_line(k, v) for k, v in states.items()]})
            return
        if stop_requested(a.run):
            out({"passed": False, "stop": True})
            return
        if now() >= deadline:
            missing = [t for t in tracks if not (td / f"{t}.wave-{a.wave}.done").exists()]
            out({"passed": False, "waiting_for": missing})
            return
        time.sleep(POLL)


def cmd_finish_track(a):
    (track_dir(a.run, a.epoch) / f"{check(a.track, NAME_RE, 'track')}.finished").touch()
    out({"finished": a.track})


def cmd_pause(a):
    if a.run and a.broker:
        (run_dir(a.run) / f"broker-{a.broker}.alive").touch()
    time.sleep(wait_secs(a.secs))
    if a.run and a.broker:
        (run_dir(a.run) / f"broker-{a.broker}.alive").touch()
    out({"paused": wait_secs(a.secs)})


# ---- worktrees ------------------------------------------------------------

def git(*args, check_rc=True):
    r = subprocess.run(["git", *map(str, args)], capture_output=True, text=True, timeout=600)
    if check_rc and r.returncode != 0:
        raise SystemExit(f"git {' '.join(map(str, args))}: {(r.stderr or r.stdout).strip()[-400:]}")
    return r


def run_plan(run):
    return read_json(run_dir(run) / "plan.json", {}) if run else {}


def run_base(run):
    return run_plan(run).get("base") or Config.base


def run_mode(run):
    return run_plan(run).get("integrate") or Config.integrate


def run_gates(run):
    """The gates of a run: the profile's, else the default for the run's mode (CI; none when local)."""
    return normalize_gates(Config.gates_raw, run_mode(run))


def lane_branch(slug):
    return Config.branch.replace("{slug}", slug)


def proc_started(pid):
    """A live process's start time: None if it is gone or a zombie, "" if it runs but its start
    time cannot be read (no /proc and no ps), so a caller falls back to the group check alone."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    stat = Path(f"/proc/{pid}/stat")
    if Path("/proc/self/stat").exists():
        try:
            fields = stat.read_text().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            return None
        return None if fields[0] == "Z" else fields[19]  # state, then starttime (clock ticks)
    try:
        r = subprocess.run(["ps", "-o", "stat=,lstart=", "-p", str(pid)], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return ""
    line = r.stdout.strip()
    if r.returncode != 0 or not line or line.startswith("Z"):
        return None
    return line.split(None, 1)[1] if " " in line else ""


def pid_alive(pid, started=None):
    """True if pid runs (not a zombie), still leads its own process group (a detached setup or gate
    does) and, when its saved start time is given, is the same process, not a reused pid."""
    try:
        if os.getpgid(int(pid)) != int(pid):
            return False
    except (OSError, ValueError, TypeError):
        return False
    now_started = proc_started(pid)
    return now_started is not None and (not started or not now_started or now_started == started)


def setup_wait():
    return float(os.environ.get("LW_SETUP_TIMEOUT") or Config.worktree_setup_wait or 480)


def run_setup(path, run, slug, kind, start):
    """Run (or wait for) the profile's worktreeSetup command in a lane worktree.

    The setup runs detached, in its own session, logging to the lane's setup-<kind>.log and writing
    its exit code to setup-<kind>.rc, so a killed agent call does not kill it and a setup longer
    than one call keeps going. Each call waits at most worktreeSetupWait seconds (LW_SETUP_TIMEOUT
    overrides, default 480): a setup still running then reports pending, and the next call waits
    for it instead of starting another. With start false, only a running setup is waited for.
    """
    d = lane_dir(run, slug)
    d.mkdir(parents=True, exist_ok=True)
    log, rc, pidf = d / f"setup-{kind}.log", d / f"setup-{kind}.rc", d / f"setup-{kind}.pid"
    proc = None
    saved = read_json(pidf, None)
    saved = saved if isinstance(saved, dict) else {"pid": saved}
    alive = lambda: pid_alive(saved.get("pid"), saved.get("started"))
    running = not rc.exists() and alive()
    if not running:
        if not start:
            return None
        rc.unlink(missing_ok=True)
        with open(log, "wb") as lf:
            # The exit code goes to a temporary file first, so a reader never sees it half written.
            proc = subprocess.Popen(["bash", "-c", 'bash -c "$LW_SETUP_CMD"; echo $? > "$LW_SETUP_RC.tmp" && mv "$LW_SETUP_RC.tmp" "$LW_SETUP_RC"'], cwd=path,
                                    stdin=subprocess.DEVNULL, stdout=lf, stderr=subprocess.STDOUT, start_new_session=True,
                                    env=dict(os.environ, LW_SETUP_CMD=Config.worktree_setup, LW_SETUP_RC=str(rc)))
        saved = {"pid": proc.pid, "started": proc_started(proc.pid)}
        write_atomic(pidf, json.dumps(saved))
    deadline = now() + setup_wait()
    while not rc.exists() and now() < deadline:
        if proc is not None and proc.poll() is not None and not rc.exists():
            break  # the wrapper died without writing its code
        time.sleep(0.2)
    if proc is not None and rc.exists():
        proc.wait()
    tail = log.read_bytes()[-400:].decode(errors="replace").strip() if log.exists() else ""
    code = rc.read_text().strip() if rc.exists() else ""
    if not code:
        if proc is not None and proc.poll() is not None or not alive():
            return {"ok": False, "tail": tail}
        return {"ok": False, "pending": True, "tail": tail}
    return {"ok": code == "0", "tail": tail}


def cmd_worktree(a):
    """Create or reuse a lane's worktree with absolute paths, and record it in the lane state.

    Default: the implementation worktree wf-<slug> on --branch (default: the profile's branch
    template; reused if it exists, else from the local branch, else from origin/<branch>, else new
    from origin/<base>). A new worktree (implementation or review) runs the profile's worktreeSetup.
    --review: the detached review worktree review-<slug>, moved to the current origin/<branch>
    (in local mode: the local branch). The base is the run plan's "base", else the profile's.
    --remove: remove the worktree (and, for the implementation one, the local branch).
    Without --branch, a lane that already has one in its state keeps it.
    """
    slug = check(a.lane, SLUG_RE, "lane slug")
    go = Config.need_repo()
    base = run_base(a.run)
    local_mode = run_mode(a.run) == "local"
    # Local mode never talks to a remote: lanes branch from the local base and are reviewed there.
    base_ref = base if local_mode else f"origin/{base}"
    wt_root = Config.worktrees
    wt_root.mkdir(parents=True, exist_ok=True)
    branch = a.branch or read_json(lane_dir(a.run, slug) / "state.json", {}).get("branch") or lane_branch(slug)
    check(branch, BRANCH_RE, "branch")
    path = wt_root / (f"review-{slug}" if a.review else f"wf-{slug}")
    if a.remove:
        if path.exists():
            git("-C", go, "worktree", "remove", "--force", path)
        if not a.review:
            git("-C", go, "branch", "-D", branch, check_rc=False)
        git("-C", go, "worktree", "prune", check_rc=False)
        out({"removed": str(path)})
        return
    if local_mode:
        remote = False
        review_ref = branch
        if a.review and git("-C", go, "rev-parse", "-q", "--verify", f"refs/heads/{branch}", check_rc=False).returncode:
            raise SystemExit(f"branch {branch} does not exist yet")
    else:
        git("-C", go, "fetch", "-q", "origin", base)
        remote = git("-C", go, "fetch", "-q", "origin", f"{branch}:refs/remotes/origin/{branch}", check_rc=False).returncode == 0
        review_ref = f"origin/{branch}"
    created = False
    if a.review:
        if not local_mode and not remote:
            raise SystemExit(f"origin/{branch} does not exist yet")
        if (path / ".git").exists() and Config.worktree_setup:
            # Never reset under a setup that still runs there: wait for it first, and record its end.
            waited = run_setup(path, a.run, slug, "review", start=False)
            if waited is not None:
                update_state(a.run, slug, {"setup_ok_review": waited["ok"]})
                if waited.get("pending"):
                    out({"worktree": str(path), "branch": None, "created": False, "setup": waited})
                    return
        if (path / ".git").exists():
            # The review worktree never holds work: drop what a rerun left behind.
            # clean without -x keeps ignored files such as installed dependencies.
            git("-C", path, "reset", "-q", "--hard")
            git("-C", path, "clean", "-fdq")
            git("-C", path, "checkout", "-q", "--detach", review_ref)
        else:
            git("-C", go, "worktree", "add", "-q", "--detach", path, review_ref)
            created = True
    elif not (path / ".git").exists():
        if (run_dir(a.run) / "DRAIN").exists():
            # Draining: lanes already under way finish; a lane that has no worktree yet never starts.
            out({"stop": True, "drain": True, "error": f"run {a.run} is draining: lane {slug} must not start"})
            return
        local = git("-C", go, "rev-parse", "-q", "--verify", f"refs/heads/{branch}", check_rc=False).returncode == 0
        if local:
            git("-C", go, "worktree", "add", "-q", path, branch)
        elif remote:
            git("-C", go, "worktree", "add", "-q", "--track", "-b", branch, path, f"origin/{branch}")
        else:
            git("-C", go, "worktree", "add", "-q", "--no-track", "-b", branch, path, base_ref)
        created = True
    head = git("-C", path, "rev-parse", "HEAD").stdout.strip()
    dirty = len([l for l in git("-C", path, "status", "--porcelain").stdout.splitlines() if l])
    counts = git("-C", path, "rev-list", "--left-right", "--count", f"{base_ref}...HEAD").stdout.split()
    res = {"worktree": str(path), "branch": None if a.review else branch, "head": head, "created": created,
           "dirty_files": dirty, "behind_base": int(counts[0]), "ahead_of_base": int(counts[1])}
    st = read_json(lane_dir(a.run, slug) / "state.json", {})
    if not a.review:
        changes = {"worktree": str(path), "branch": branch}
        if not st.get("stage"):
            changes["stage"] = "impl"
        update_state(a.run, slug, changes)
    if Config.worktree_setup:
        # A new worktree, or one whose setup never finished well (failed, still running, or cut
        # off with the agent call that ran it), (re)runs the setup or waits for the running one.
        kind = "review" if a.review else "impl"
        key = f"setup_ok_{kind}" if a.review else "setup_ok"
        if created or st.get(key) is not True:
            update_state(a.run, slug, {key: False})
            res["setup"] = run_setup(path, a.run, slug, kind, start=True)
            update_state(a.run, slug, {key: res["setup"]["ok"]})
    out(res)


# ---- GitHub PR state and CI (merge agent) ---------------------------------

def gh_api(path):
    gh = os.environ.get("LW_GH", "gh")
    r = subprocess.run([gh, "api", path], capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip()[-300:])
    return json.loads(r.stdout)


def pr_state(pr):
    p = gh_api(f"repos/{Config.gh_repo}/pulls/{int(pr)}")
    res = {"pr": int(pr), "state": p.get("state"), "merged": bool(p.get("merged")), "merge_sha": p.get("merge_commit_sha") if p.get("merged") else "",
           "draft": bool(p.get("draft")), "head": p["head"]["sha"], "branch": p["head"]["ref"], "mergeable_state": p.get("mergeable_state")}
    if not res["merged"]:
        cmp = gh_api(f"repos/{Config.gh_repo}/compare/{p['base']['ref']}...{p['head']['sha']}")
        res["behind_by"] = cmp.get("behind_by")
    return res


def cmd_pr_state(a):
    try:
        out(pr_state(a.pr))
    except (RuntimeError, KeyError, ValueError) as e:
        out({"error": str(e)})


def check_summary(head):
    runs = []
    for page in range(1, 11):
        got = gh_api(f"repos/{Config.gh_repo}/commits/{head}/check-runs?per_page=100&page={page}").get("check_runs", [])
        runs += got
        if len(got) < 100:
            break
    # Commit statuses (older CI integrations) count as checks too, by context.
    for st in (gh_api(f"repos/{Config.gh_repo}/commits/{head}/status?per_page=100").get("statuses") or []):
        state = st.get("state")
        runs.append({"id": st.get("id") or 0, "name": st.get("context", ""), "details_url": st.get("target_url") or "",
                     "status": "completed" if state in ("success", "failure", "error") else "in_progress",
                     "conclusion": state if state != "error" else "failure"})
    latest = {}
    for r in runs:  # a rerun adds a newer run of the same name; keep the newest
        n = r.get("name", "")
        if n not in latest or (r.get("id") or 0) > (latest[n].get("id") or 0):
            latest[n] = r
    pending, failed, passed = [], [], []
    for n, r in sorted(latest.items()):
        if r.get("status") != "completed":
            pending.append(n)
        elif r.get("conclusion") in ("success", "neutral", "skipped"):
            passed.append(n)
        else:
            url = r.get("details_url") or ""
            m = re.search(r"/actions/runs/(\d+)/job/(\d+)", url)
            failed.append({"name": n, "conclusion": r.get("conclusion"), "run_id": m.group(1) if m else "", "job_id": m.group(2) if m else ""})
    if not latest:
        return pending, failed, passed, ["(no check runs yet)"]
    missing = [c for c in Config.required_checks if not any(n == c or n.startswith(c + " ") for n in latest)]
    return pending, failed, passed, missing


def cmd_ci_wait(a):
    """Wait (up to --wait seconds) until every check run on the head has finished; one compact answer."""
    deadline = now() + wait_secs(a.wait)
    poll = float(os.environ.get("LW_CI_POLL", "30"))
    errors = 0
    while True:
        if a.broker:
            (run_dir(a.run) / f"broker-{a.broker}.alive").touch()
        try:
            pending, failed, passed, missing = check_summary(a.head)
            errors = 0
            if failed and not pending:
                out({"state": "failure", "head": a.head, "failed": failed, "passed": len(passed)})
                return
            if not pending and not missing:
                out({"state": "success", "head": a.head, "passed": len(passed)})
                return
        except (RuntimeError, ValueError) as e:
            errors += 1
            if errors >= 3:
                out({"state": "error", "head": a.head, "error": str(e)})
                return
            pending, failed, missing = ["?"], [], []
        if stop_requested(a.run):
            out({"state": "pending", "head": a.head, "stop": True})
            return
        if now() >= deadline:
            out({"state": "pending", "head": a.head, "pending": pending, "missing": missing, "failed_so_far": failed})
            return
        time.sleep(poll)


# ---- gates (merge agent) --------------------------------------------------

THREADS_QUERY = """query($o:String!,$r:String!,$n:Int!,$c:String){repository(owner:$o,name:$r){pullRequest(number:$n){
reviewThreads(first:100,after:$c){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated path line
comments(first:1){nodes{author{login} body url}}}}}}}"""


def gh_graphql(query, **variables):
    gh = os.environ.get("LW_GH", "gh")
    args = [gh, "api", "graphql", "-f", f"query={query}"]
    for k, v in variables.items():
        if v is not None:
            args += ["-F" if isinstance(v, int) else "-f", f"{k}={v}"]
    r = subprocess.run(args, capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip()[-300:])
    return json.loads(r.stdout)


def unresolved_threads(pr):
    """Unresolved review threads of a PR: GraphQL, or where GraphQL is refused, the REST route that
    environment offers (repos/<repo>/pulls/<n>/ccr/review_threads)."""
    owner, name = Config.gh_repo.split("/", 1)
    try:
        nodes, cursor = [], None
        while True:
            d = gh_graphql(THREADS_QUERY, o=owner, r=name, n=int(pr), c=cursor)
            rt = d["data"]["repository"]["pullRequest"]["reviewThreads"]
            nodes += rt["nodes"]
            if not rt["pageInfo"]["hasNextPage"]:
                break
            cursor = rt["pageInfo"]["endCursor"]
    except RuntimeError as e:
        if "graphql" not in str(e).lower():
            raise
        nodes = gh_api(f"repos/{Config.gh_repo}/pulls/{int(pr)}/ccr/review_threads")
        if isinstance(nodes, dict):
            nodes = nodes.get("threads") or nodes.get("review_threads") or []
    open_ = []
    for t in nodes:
        if t.get("isResolved") or t.get("is_resolved") or t.get("resolved"):
            continue
        first = ((t.get("comments") or {}).get("nodes") or [{}])[0] if isinstance(t.get("comments"), dict) else {}
        open_.append({"id": t.get("id"), "where": f"{t.get('path', '')}:{t.get('line') or ''}",
                      "author": ((first.get("author") or {}).get("login") or ""), "url": first.get("url", "")})
    return open_


def gate_spec(run, name):
    gates = run_gates(run)
    for g in gates:
        if g["name"] == name:
            return g
    raise SystemExit(f"unknown gate {name!r}; this run's gates: {', '.join(g['name'] for g in gates) or 'none'}")


def gate_ci(a, g):
    pending, failed, passed, missing = check_summary(a.head)
    if failed and not pending:
        return {"state": "fail", "failed": failed}
    if not pending and not missing:
        return {"state": "pass", "passed": len(passed)}
    return {"state": "pending", "pending": pending, "missing": missing}


def gate_threads(a, g):
    open_ = unresolved_threads(a.pr)
    return {"state": "pass"} if not open_ else {"state": "fail", "threads": open_}


def session_pids(sid):
    """The pids in session sid, from /proc where it exists; None when it cannot be listed."""
    if not Path("/proc/self/stat").exists():
        return None
    pids = []
    for st in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = st.read_text().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            continue
        if fields[3] == str(sid) and fields[0] != "Z":  # field 6 of stat: the session id
            pids.append(int(st.parent.name))
    return pids


def session_alive(sid):
    pids = session_pids(sid)
    if pids is not None:
        return bool(pids)
    try:
        return subprocess.run(["pgrep", "-s", str(sid)], capture_output=True).returncode == 0
    except OSError:
        return pid_alive(sid)


def kill_session(sid):
    """Stop every process of the session a detached gate started (sid is its leader's pid): the
    command under `timeout` runs in a process group of its own, but in the same session."""
    try:
        sid = int(sid)
    except (TypeError, ValueError):
        return
    if sid <= 1:
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        pids = session_pids(sid)
        if pids is not None:
            for pid in pids:
                try:
                    os.kill(pid, sig)
                except OSError:
                    pass
        else:
            try:
                subprocess.run(["pkill", f"-{sig.name[3:]}", "-s", str(sid)], capture_output=True)
            except OSError:
                try:
                    os.killpg(sid, sig)
                except OSError:
                    pass
        for _ in range(50):
            if not session_alive(sid):
                return
            time.sleep(0.1)


def stop_gate(pid_file):
    """Stop what is left of the check a gate .pid file names, and forget the file.

    The session is the check's as long as its leader's pid was not taken by another process: the
    leader is gone (no one else can lead that session id), a zombie, or still the same process."""
    info = read_json(pid_file, {}) or {}
    pid = info.get("pid")
    if isinstance(pid, int) and pid > 1:
        try:
            os.kill(pid, 0)
            now_started = proc_started(pid)  # None: a zombie, still the check's
        except OSError:
            now_started = None  # gone: what is left in its session is the check's
        if not (now_started and info.get("started") and now_started != info.get("started")):
            kill_session(pid)
    pid_file.unlink(missing_ok=True)


def gate_local(a, g, start=True):
    """Run a local command on the head, once per head, in the background; poll its result.

    With start false a gate that is neither finished nor running is reported queued: cmd_gate runs
    a lane's local gates one at a time, since they share one worktree.

    The command runs in a detached gate worktree (gate-<lane>) checked out at the head, after the
    gate's setup (default: the profile's worktreeSetup), under `timeout <timeoutMin>m`. Its result
    is kept per head, so asking again never reruns a finished check.
    """
    d = lane_dir(a.run, a.lane) / "gates"
    d.mkdir(parents=True, exist_ok=True)
    key = f"{check(g['name'], NAME_RE, 'gate name')}-{a.head[:12]}"
    res_f, log_f, pid_f = d / f"{key}.json", d / f"{key}.log", d / f"{key}.pid"
    res = read_json(res_f, None)
    if res is not None:
        if res.get("rc") == 0:
            return {"state": "pass"}
        tail = log_f.read_text(encoding="utf-8", errors="replace").splitlines()[-80:] if log_f.exists() else []
        ci = lane_dir(a.run, a.lane) / "ci"
        ci.mkdir(parents=True, exist_ok=True)
        f = ci / f"gate-{key}.md"
        write_atomic(f, f"# Gate {g['name']} failed at {a.head}\n\nCommand: `{g['run']}` (exit {res.get('rc')})\n\n```\n" + "\n".join(tail) + "\n```\n")
        return {"state": "fail", "rc": res.get("rc"), "file": str(f)}
    info = read_json(pid_f, {}) or {}
    if pid_alive(info.get("pid"), info.get("started")):
        return {"state": "pending", "running": g["name"]}
    if not start:
        return {"state": "pending", "queued": g["name"]}
    # Every local gate of the lane shares the gate worktree, and cmd_gate starts them one at a time:
    # whatever still runs there belongs to an older head. Stop all of it first (its whole session:
    # `timeout` moves the command into a process group of its own), so two checks never share files.
    for old in d.glob("*.pid"):
        # Its own pid file too: a check whose leader died without a result (killed alone) may have
        # left its command running there.
        stop_gate(old)
    go = Config.need_repo()
    path = Config.worktrees / f"gate-{a.lane}"
    if run_mode(a.run) != "local":
        branch = read_json(lane_dir(a.run, a.lane) / "state.json", {}).get("branch") or lane_branch(a.lane)
        git("-C", go, "fetch", "-q", "origin", f"{branch}:refs/remotes/origin/{branch}", check_rc=False)
    if (path / ".git").exists():
        git("-C", path, "reset", "-q", "--hard")
        git("-C", path, "clean", "-fdq")
        git("-C", path, "checkout", "-q", "--detach", a.head)
    else:
        git("-C", go, "worktree", "add", "-q", "--detach", path, a.head)
    setup = g.get("setup", Config.worktree_setup) or "true"
    script = (f"( {setup} ) && timeout {int(g.get('timeoutMin', 30))}m bash -c {shlex.quote(g['run'])}; rc=$?; "
              f"printf '{{\"rc\": %d}}' $rc > {shlex.quote(str(res_f))}.tmp && mv {shlex.quote(str(res_f))}.tmp {shlex.quote(str(res_f))}")
    with open(log_f, "w") as log:
        proc = subprocess.Popen(["bash", "-c", script], cwd=path, stdout=log, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, start_new_session=True)
    write_atomic(pid_f, json.dumps({"pid": proc.pid, "started": proc_started(proc.pid), "head": a.head, "ts": now()}))
    return {"state": "pending", "started": g["name"]}


def clean_update(run, lane, approved, head):
    """Is head the approved head plus only clean branch updates? Returns (ok, reason).

    Each commit on the branch's own line (first parents) after the approved head must be a merge of
    the base that adds nothing: two parents, its second parent on the base, and its tree exactly
    the automatic merge of its parents. A merge with a hand-resolved conflict or extra edits (an
    "evil merge"), or any other commit, is new content nobody reviewed.
    """
    go = Config.need_repo()
    if git("-C", go, "merge-base", "--is-ancestor", approved, head, check_rc=False).returncode:
        return False, f"{approved} is not an ancestor of {head}"
    base = run_base(run)
    base_ref = base if run_mode(run) == "local" else f"origin/{base}"
    for ln in git("-C", go, "log", "--first-parent", "--format=%H %P", f"{approved}..{head}").stdout.splitlines():
        sha, *parents = ln.split()
        if len(parents) != 2:
            return False, f"{sha[:12]} is not a merge of the base"
        if git("-C", go, "merge-base", "--is-ancestor", parents[1], base_ref, check_rc=False).returncode:
            return False, f"{sha[:12]} merges something that is not on {base}"
        auto = git("-C", go, "merge-tree", "--write-tree", "--no-messages", parents[0], parents[1], check_rc=False)
        tree = git("-C", go, "rev-parse", f"{sha}^{{tree}}").stdout.strip()
        if auto.returncode or auto.stdout.split("\n")[0].strip() != tree:
            return False, f"{sha[:12]} differs from the automatic merge of its parents (a hand-resolved conflict or extra edits)"
    return True, ""


def cmd_head_check(a):
    """Is --head the --approved head, or a clean branch update of it (see clean_update)?"""
    check(a.lane, SLUG_RE, "lane slug")
    for v in (a.approved, a.head):
        if not re.fullmatch(r"[0-9a-f]{7,40}", v or ""):
            raise SystemExit("--approved and --head must be commit shas")
    if a.approved == a.head:
        out({"ok": True, "same": True})
        return
    if run_mode(a.run) != "local":
        git("-C", Config.need_repo(), "fetch", "-q", "origin", check_rc=False)
    ok, reason = clean_update(a.run, a.lane, a.approved, a.head)
    out({"ok": ok, "reason": reason} if not ok else {"ok": True, "branch_update": True})


def gate_owner(a, g):
    ap = read_json(lane_dir(a.run, a.lane) / "owner-approval.json", None)
    if not ap or (a.pr and ap.get("pr") and int(ap["pr"]) != int(a.pr)):
        return {"state": "awaiting_owner", "notes": "no owner approval for this PR"}
    if ap.get("head") == a.head:
        return {"state": "pass", "approved": a.head}
    if run_mode(a.run) != "local":
        git("-C", Config.need_repo(), "fetch", "-q", "origin", check_rc=False)
    ok, reason = clean_update(a.run, a.lane, ap["head"], a.head)
    if ok:
        return {"state": "pass", "approved": ap["head"], "branch_update": True}
    return {"state": "awaiting_owner", "notes": f"the owner approved {ap['head']}; {a.head} is not that head or a clean branch update of it: {reason}"}


GATE_FNS = {"ci": gate_ci, "threads": gate_threads, "local": gate_local, "owner-approval": gate_owner}


def cmd_gate(a):
    """Run the named gates on a head until they all pass, one fails, or --wait runs out.

    state: pass (all passed) | fail (the first failing gate, in order) | awaiting_owner | pending
    (still running at the deadline: run it again) | error.
    """
    check(a.lane, SLUG_RE, "lane slug")
    names = [n for n in (a.gates or "").split(",") if n]
    if not re.fullmatch(r"[0-9a-f]{7,40}", a.head or ""):
        raise SystemExit("--head must be a commit sha (hex)")
    specs = [gate_spec(a.run, n) for n in names]
    if run_mode(a.run) == "local" and any(g["kind"] in ("ci", "threads") for g in specs):
        raise SystemExit("ci and threads gates need GitHub PRs; this run is local")
    if a.rerun:
        for g in specs:
            if g["kind"] == "local":
                # Stop the check if it still runs, so a rerun never starts a second copy beside it.
                key = lane_dir(a.run, a.lane) / "gates" / f"{g['name']}-{a.head[:12]}"
                stop_gate(key.with_suffix(".pid"))
                key.with_suffix(".json").unlink(missing_ok=True)
    if any(g["kind"] in ("ci", "threads") for g in specs) and not a.pr and run_mode(a.run) != "local":
        raise SystemExit("--pr is required for ci and threads gates")
    deadline = now() + wait_secs(a.wait)
    poll = float(os.environ.get("LW_CI_POLL", "30"))
    errors = 0
    while True:
        if a.broker:
            (run_dir(a.run) / f"broker-{a.broker}.alive").touch()
        results, pending, local_busy = [], False, False
        try:
            for g in specs:
                fn = GATE_FNS[g["kind"]]
                r = gate_local(a, g, start=not local_busy) if g["kind"] == "local" else fn(a, g)
                local_busy = local_busy or (g["kind"] == "local" and r["state"] == "pending")
                r = dict(r, gate=g["name"], kind=g["kind"])
                results.append(r)
                if r["state"] in ("fail", "awaiting_owner"):
                    out({"state": r["state"], "gate": g["name"], "kind": g["kind"], "head": a.head, "result": r, "gates": results})
                    return
                pending = pending or r["state"] == "pending"
            errors = 0
        except (RuntimeError, ValueError, KeyError) as e:
            errors += 1
            if errors >= 3:
                out({"state": "error", "head": a.head, "error": str(e)})
                return
            pending = True
        if not pending:
            out({"state": "pass", "head": a.head, "gates": results})
            return
        if stop_requested(a.run):
            out({"state": "pending", "head": a.head, "stop": True})
            return
        if now() >= deadline:
            out({"state": "pending", "head": a.head, "gates": results})
            return
        slow = any(g["kind"] in ("ci", "threads") for g in specs)
        time.sleep(min(poll if slow else POLL, max(deadline - now(), 0.05)))


def cmd_owner_approve(a):
    """Record the owner's approval of one PR head and queue a merge request from <lane>/owner.

    Run only by the session the owner talks to, on the owner's explicit words; no agent runs it.
    """
    slug = check(a.lane, SLUG_RE, "lane slug")
    if not re.fullmatch(r"[0-9a-f]{40}", a.head or ""):
        raise SystemExit("--head must be the full 40-character head sha the owner approved")
    if not a.pr and run_mode(a.run) != "local":
        raise SystemExit("--pr is required: the PR the owner approved")
    write_atomic(lane_dir(a.run, slug) / "owner-approval.json", json.dumps({"pr": a.pr, "head": a.head, "ts": round(now())}))
    rid = f"{slug}-owner-{uuid.uuid4().hex[:8]}"
    req = {"id": rid, "type": "merge", "from": f"{slug}/owner", "question": json.dumps({"pr": a.pr, "head": a.head}),
           "worktree": "", "ts": round(now())}
    write_atomic(req_dir(a.run, "new") / f"{rid}.json", json.dumps(req))
    update_state(a.run, slug, {"status": "active", "stage": "merge", "owner_approved": a.head})
    out({"approved": True, "id": rid, "merger_alive": broker_alive(a.run, "merge")})


def checked_out_branches(go):
    return {ln.split(" ", 1)[1].replace("refs/heads/", "") for ln in git("-C", go, "worktree", "list", "--porcelain").stdout.splitlines()
            if ln.startswith("branch ")}


def cmd_ensure_base(a):
    """Create the run's base branch (the plan's "base") from the profile's base if it is missing.

    Local mode needs a base that no worktree has checked out, because lanes are merged into it with
    plumbing commands, not in a checkout.
    """
    go = Config.need_repo()
    base, src, local_mode = run_base(a.run), Config.base, run_mode(a.run) == "local"
    check(base, BRANCH_RE, "base")
    created = False
    if local_mode:
        if git("-C", go, "rev-parse", "-q", "--verify", f"refs/heads/{base}", check_rc=False).returncode:
            git("-C", go, "branch", base, src)
            created = True
        if base in checked_out_branches(go):
            out({"ok": False, "base": base, "error": f"{base} is checked out in a worktree; local mode merges into a branch nobody has checked out"})
            sys.exit(1)
    else:
        git("-C", go, "fetch", "-q", "origin", check_rc=False)
        if git("-C", go, "rev-parse", "-q", "--verify", f"refs/remotes/origin/{base}", check_rc=False).returncode:
            git("-C", go, "push", "-q", "origin", f"refs/remotes/origin/{src}:refs/heads/{base}")
            created = True
    out({"ok": True, "base": base, "from": src, "created": created, "mode": run_mode(a.run)})


def cmd_local_merge(a):
    """Local mode: squash-merge a lane branch into the run's base branch without a checkout.

    The merge is computed with `git merge-tree --write-tree` and committed with commit-tree; the
    base ref moves with a compare-and-swap, so a concurrent move is retried once, never lost.
    """
    slug = check(a.lane, SLUG_RE, "lane slug")
    go = Config.need_repo()
    base = run_base(a.run)
    branch = read_json(lane_dir(a.run, slug) / "state.json", {}).get("branch") or lane_branch(slug)
    head = git("-C", go, "rev-parse", f"refs/heads/{branch}").stdout.strip()
    if a.head and head != a.head:
        out({"status": "head_moved", "head": head})
        return
    if base in checked_out_branches(go):
        out({"status": "merge_blocked", "notes": f"{base} is checked out in a worktree; local runs land on a branch nobody has checked out (lw ensure-base)"})
        return
    for _ in range(2):
        base_sha = git("-C", go, "rev-parse", f"refs/heads/{base}").stdout.strip()
        r = git("-C", go, "merge-tree", "--write-tree", "--name-only", "--no-messages", base_sha, head, check_rc=False)
        lines = r.stdout.splitlines()
        if r.returncode == 1:
            out({"status": "conflict", "files": [ln for ln in lines[1:] if ln], "notes": f"{branch} conflicts with {base}"})
            return
        if r.returncode:
            raise SystemExit(f"git merge-tree: {(r.stderr or r.stdout).strip()[-300:]}")
        tree = lines[0]
        if tree == git("-C", go, "rev-parse", f"{base_sha}^{{tree}}").stdout.strip():
            update_state(a.run, slug, {"status": "merged", "merge_sha": base_sha})
            out({"status": "merged", "merge_sha": base_sha, "noop": True})
            return
        msg = a.message or f"{branch} (lane {slug})"
        commit = git("-C", go, "commit-tree", tree, "-p", base_sha, "-m", msg).stdout.strip()
        if git("-C", go, "update-ref", f"refs/heads/{base}", commit, base_sha, check_rc=False).returncode == 0:
            update_state(a.run, slug, {"status": "merged", "merge_sha": commit})
            out({"status": "merged", "merge_sha": commit})
            return
    out({"status": "retry", "notes": f"{base} kept moving during the merge"})


def cmd_stopcheck(a):
    banner = stop_banner(a.paths or [os.getcwd()])
    if banner:
        print(banner)
        sys.exit(3)


def cmd_resume(a):
    """Before relaunching a stopped or drained run: clear its STOP and DRAIN markers."""
    cleared = []
    for name in ("STOP", "DRAIN"):
        f = run_dir(a.run) / name
        if f.exists():
            f.unlink()
            cleared.append(name)
    out({"resumed": True, "cleared": cleared})


def cmd_stop(a):
    if a.drain:
        (run_dir(a.run) / "DRAIN").touch()
        out({"drain": True})
        return
    (run_dir(a.run) / "STOP").touch()
    out({"stop": True})


def lane_errors(l, mode, gate_names):
    """Checks every lane gets, whatever the plan's shape. Returns (slug or None, errors)."""
    errs = []
    if not isinstance(l, dict):
        return None, [f"a lane must be an object, not {l!r}"]
    s = l.get("slug")
    if not isinstance(s, str) or not SLUG_RE.fullmatch(s):
        return None, [f"bad slug {s!r} (lowercase letters, digits, '-')"]
    issues, tasks = l.get("issues", []), l.get("tasks", [])
    if not issues and not tasks:
        errs.append(f"{s}: no issues and no tasks")
    if not (isinstance(issues, list) and all(isinstance(i, int) and i > 0 for i in issues)):
        errs.append(f"{s}: issues must be a list of issue numbers")
    if not (isinstance(tasks, list) and all(isinstance(t, str) and t.strip() for t in tasks)):
        errs.append(f"{s}: tasks must be a list of task descriptions")
    for k in ("hot", "touches", "labels", "deps", "gates"):
        v = l.get(k, [])
        if not (isinstance(v, list) and all(isinstance(x, str) and x.strip() for x in v)):
            errs.append(f"{s}: {k} must be a list of strings")
    for t in l.get("touches", []) if isinstance(l.get("touches", []), list) else []:
        if isinstance(t, str) and (re.search(r"[*?\[\]{}]", t) or ".." in t.split("/") or t.startswith("/")):
            errs.append(f"{s}: touches {t!r} must be a repo-relative file or directory path (no globs, .. or leading /)")
    branch = l.get("branch", lane_branch(s))
    if not (isinstance(branch, str) and BRANCH_RE.fullmatch(branch)):
        errs.append(f"{s}: bad branch {branch!r}")
    elif Config.branch_pattern and not Config.branch_pattern.fullmatch(branch):
        errs.append(f"{s}: branch {branch!r} does not match the profile's branchPattern {Config.branch_pattern.pattern!r}")
    if mode == "pr-only" and l.get("deps"):
        errs.append(f"{s}: pr-only runs merge nothing, so lanes cannot depend on each other; use squash into an integration branch (plan \"base\")")
    for gname in l.get("gates", []) if isinstance(l.get("gates", []), list) else []:
        if Config.state and gname not in gate_names:
            errs.append(f"{s}: unknown gate {gname!r}")
    for k in ("implModel", "reviewModel"):
        if k in l and not (isinstance(l[k], str) and l[k].strip()):
            errs.append(f"{s}: {k} must be a model name or alias")
    for k in ("implEffort", "reviewEffort"):
        if k in l and l[k] not in ("low", "medium", "high", "xhigh", "max"):
            errs.append(f"{s}: {k} must be low, medium, high, xhigh or max")
    return s, errs


def plan_lanes(plan):
    if "lanes" in plan:
        return list(plan.get("lanes") or [])
    return [l for w in plan.get("waves") or [] if isinstance(w, dict) for l in w.get("lanes") or [] if isinstance(w.get("lanes"), list)]


def find_cycle(deps):
    """One dependency cycle as a list of slugs (first == last), or None."""
    color, stack = {}, []

    def visit(n):
        color[n] = 1
        stack.append(n)
        for d in deps.get(n, []):
            if d not in deps:
                continue
            if color.get(d) == 1:
                return stack[stack.index(d):] + [d]
            if not color.get(d):
                c = visit(d)
                if c:
                    return c
        stack.pop()
        color[n] = 2
        return None

    for n in deps:
        if not color.get(n):
            c = visit(n)
            if c:
                return c
    return None


def str_list(l, key):
    """A lane's list field with only its strings (lane_errors reports anything else)."""
    v = l.get(key, [])
    return [x for x in v if isinstance(x, str)] if isinstance(v, list) else []


def plan_shape_errors(plan):
    """The top-level shape every later check relies on."""
    if not isinstance(plan, dict):
        return ["the plan must be a JSON object"]
    return [f"plan.{k} must be a list" for k in ("lanes", "waves", "tracks") if k in plan and not isinstance(plan[k], list)]


def validate(plan):
    errs = plan_shape_errors(plan)
    if errs:
        return errs
    mode = plan.get("integrate") or Config.integrate
    if mode not in INTEGRATE_MODES:
        errs.append(f"integrate must be one of {', '.join(INTEGRATE_MODES)}")
    if plan.get("base") is not None and not (isinstance(plan["base"], str) and BRANCH_RE.fullmatch(plan["base"])):
        errs.append(f"bad base {plan['base']!r}")
    gates = normalize_gates(Config.gates_raw, mode) if mode in INTEGRATE_MODES else []
    gate_names = {g["name"] for g in gates}
    if mode == "local":
        for g in gates:
            if g["kind"] in ("ci", "threads"):
                errs.append(f"gate {g['name']!r}: {g['kind']} gates need GitHub PRs; this run is local")
    if "lanes" in plan:
        # A dependency graph: workers claim lanes as their deps merge (lw claim).
        if plan.get("waves") or plan.get("tracks"):
            errs.append("a plan has either lanes (a dependency graph) or waves and tracks, not both")
        lanes = plan.get("lanes") or []
        if not lanes:
            errs.append("plan.lanes is empty")
        deps = {}
        for l in lanes:
            s, le = lane_errors(l, mode, gate_names)
            errs += le
            if s is None:
                continue
            if s in deps:
                errs.append(f"duplicate slug {s}")
            deps[s] = str_list(l, "deps")
        for s, ds in deps.items():
            for d in ds:
                if d == s:
                    errs.append(f"{s}: depends on itself")
                elif d not in deps:
                    errs.append(f"{s}: unknown dep {d}")
        cyc = find_cycle(deps)
        if cyc:
            errs.append("dependency cycle: " + " -> ".join(cyc))
        return errs
    tracks = plan.get("tracks") or []
    if not tracks:
        errs.append("plan.tracks is empty")
    for t in tracks:
        if not isinstance(t, str) or not NAME_RE.fullmatch(t):
            errs.append(f"bad track name {t!r}")
    waves = plan.get("waves") or []
    for wi, w in enumerate(waves):
        if not isinstance(w, dict) or not isinstance(w.get("lanes", []), list):
            errs.append(f"wave {wi}: must be an object with a lanes list")
    # Only well-formed waves and lane objects go on: lane_errors reports the rest.
    waves = [w if isinstance(w, dict) and isinstance(w.get("lanes", []), list) else {} for w in waves]
    lanes_of = lambda w: [l for l in w.get("lanes", []) if isinstance(l, dict)]
    where = {}
    for wi, w in enumerate(waves):
        for l in w.get("lanes", []):
            s, le = lane_errors(l, mode, gate_names)
            if s is None:
                errs += [f"wave {wi}: {e}" for e in le]
                continue
            errs += le
            if s in where:
                errs.append(f"duplicate slug {s}")
            where[s] = (wi, l.get("track"))
            if l.get("track") not in tracks:
                errs.append(f"{s}: track {l.get('track')!r} not in plan.tracks")
    for wi, w in enumerate(waves):
        hot_owner = {}
        for l in lanes_of(w):
            s = l.get("slug")
            for d in str_list(l, "deps"):
                if d == s:
                    errs.append(f"{s}: depends on itself")
                    continue
                if d not in where:
                    errs.append(f"{s}: unknown dep {d}")
                    continue
                dw, dt = where[d]
                if dw > wi:
                    errs.append(f"{s}: dep {d} is in a later wave")
                elif dw == wi and dt != l.get("track"):
                    errs.append(f"{s}: same-wave dep {d} is on another track ({dt})")
            for h in str_list(l, "hot"):
                if hot_owner.setdefault(h, l.get("track")) != l.get("track"):
                    errs.append(f"wave {wi}: hot group {h} spans tracks {hot_owner[h]} and {l.get('track')}")
    deps = {l.get("slug"): [d for d in str_list(l, "deps") if d != l.get("slug")] for w in waves for l in lanes_of(w)}
    cyc = find_cycle(deps)
    if cyc:
        errs.append("dependency cycle: " + " -> ".join(cyc))
    return errs


# ---- dependency graph: workers claim lanes ---------------------------------

SATISFIED = {"merged", "no_change"}
# A dep in one of these never lands in this run: its dependents are skipped. A dep waiting for its
# owner (awaiting_owner) or left open (ready) keeps them pending for a later relaunch.
DEAD = {"blocked", "unresolved", "stalled", "merge_blocked", "failed", "skipped"}
WAITING = {"awaiting_owner", "ready"}
# Lanes no worker picks up again in this run. A stopped lane is not finished: a relaunch resumes it.
FINISHED = (TERMINAL_STATUSES - {"stopped"}) | WAITING


def norm_path(p):
    """A repo-relative path in one spelling: no ./ segments, no doubled or edge slashes."""
    return "/".join(x for x in p.strip().split("/") if x not in ("", "."))


def touch_overlap(a, b):
    """Do two path lists overlap (one path equal to, or a directory prefix of, another)?"""
    norm = norm_path
    for x in map(norm, a):
        for y in map(norm, b):
            if x == y or x.startswith(y + "/") or y.startswith(x + "/") or not x or not y:
                return f"{x or '/'} ~ {y or '/'}"
    return None


def conflict(l1, l2):
    """Why two lanes must not run at the same time (shared hot group or overlapping touches), or None."""
    hot = sorted(set(l1.get("hot", [])) & set(l2.get("hot", [])))
    if hot:
        return "hot " + ",".join(hot)
    t = touch_overlap(l1.get("touches", []), l2.get("touches", []))
    return f"touches {t}" if t else None


def graph_levels(lanes):
    """Longest-path layers: level 0 has no deps; a lane sits one level after its deepest dep."""
    by = {l["slug"]: l for l in lanes}
    level = {}

    def lv(s, seen=()):
        if s in level:
            return level[s]
        if s in seen:
            return 0
        ds = [d for d in by[s].get("deps", []) if d in by]
        level[s] = 1 + max((lv(d, seen + (s,)) for d in ds), default=-1)
        return level[s]

    for s in by:
        lv(s)
    out_ = [[] for _ in range(max(level.values(), default=-1) + 1)]
    for l in lanes:
        out_[level[l["slug"]]].append(l["slug"])
    return out_


def cmd_graph(a):
    """The plan as a dependency graph: levels, conflicts between lanes, and a mermaid diagram."""
    plan = json.loads(Path(a.plan).read_text(encoding="utf-8"))
    errs = validate(plan)
    lanes = [] if errs else plan_lanes(plan)
    if errs:
        out({"ok": False, "errors": errs})
        sys.exit(1)
    conflicts = []
    for i, l1 in enumerate(lanes):
        for l2 in lanes[i + 1:]:
            why = conflict(l1, l2)
            if why:
                conflicts.append([l1["slug"], l2["slug"], why])
    lines = ["graph LR"]
    for l in lanes:
        what = ", ".join([f"#{i}" for i in l.get("issues", [])] + ([f"{len(l['tasks'])} task(s)"] if l.get("tasks") else []))
        lines.append(f'  {l["slug"].replace("-", "_")}["{l["slug"]}<br/>{what}"]')
    for l in lanes:
        for d in l.get("deps", []):
            lines.append(f'  {d.replace("-", "_")} --> {l["slug"].replace("-", "_")}')
    for x, y, why in conflicts:
        lines.append(f'  {x.replace("-", "_")} -.-|{why}| {y.replace("-", "_")}')
    out({"ok": True, "levels": graph_levels(lanes), "conflicts": conflicts, "mermaid": "\n".join(lines)})


def lane_states(run):
    return {l: read_json(run_dir(run) / "lanes" / l / "state.json", {}) for l in
            (p.name for p in (run_dir(run) / "lanes").glob("*") if p.is_dir())} if (run_dir(run) / "lanes").exists() else {}


def cmd_release_worker(a):
    """A worker (re)starts: the lanes its earlier instance claimed in this epoch become claimable."""
    check(a.worker, NAME_RE, "worker")
    with flock(run_dir(a.run) / ".claim.lock"):
        freed = []
        for slug, st in lane_states(a.run).items():
            c = st.get("claim") or {}
            if c.get("worker") == a.worker and c.get("epoch") == a.epoch and not c.get("done"):
                update_state(a.run, slug, {"claim": None})
                freed.append(slug)
    out({"released": freed})


def record_done(a):
    """Record the lanes a worker finished (--done slug=status,...). Its claim stays, marked done: a
    lane is worked at most once per epoch."""
    for item in [x for x in (a.done or "").split(",") if x]:
        slug, _, status = item.partition("=")
        check(slug, SLUG_RE, "lane slug")
        if status in TERMINAL_STATUSES | WAITING:
            st = read_json(lane_dir(a.run, slug) / "state.json", {})
            changes = {"claim": dict(st.get("claim") or {"worker": a.worker, "epoch": a.epoch}, done=True)}
            if st.get("status") not in FINISHED:
                changes["status"] = status
            update_state(a.run, slug, changes)
    a.done = ""


def claim_answer(s, prev, retried, **extra):
    # A retried (or recovered) lane resumes as active, whatever status it ended with before.
    shown = dict(prev, status="active") if retried and prev else prev
    return dict({"lane": s, "prev": prev, "prev_line": status_line(s, shown) if shown else "", "retried": retried, "skipped": []}, **extra)


def claim_once(a, plan, retry, holding):
    """One pass over the graph under the claim lock: skip lanes whose deps can never land, and claim
    the first lane that is ready. Returns the answer, or None to wait."""
    lanes = plan_lanes(plan)
    by = {l["slug"]: l for l in lanes}
    states = lane_states(a.run)
    status = lambda s: (states.get(s) or {}).get("status") or ""
    claim = lambda s: (states.get(s) or {}).get("claim") or {}
    worked = lambda s: claim(s).get("epoch") == a.epoch and bool(claim(s).get("done"))
    # A merged lane is never retried, even when a relaunch keeps it in the retry list.
    retryable = lambda s: s in retry and status(s) != "merged" and not worked(s)
    running = [s for s in by if claim(s).get("epoch") == a.epoch and not claim(s).get("done") and status(s) not in FINISHED]
    deps_of = lambda s: (by.get(s) or {}).get("deps", [])
    memo_dead, memo_held = {}, {}

    def dead(d):
        """d will end this epoch without landing: it did (and is not run again), or a dep of it is
        dead, so it will be skipped. Transitive, so a retried lane whose own dep is dead counts."""
        if d not in memo_dead:
            st = status(d)
            if st in SATISFIED or d in running:
                memo_dead[d] = False
            elif worked(d) or (st in DEAD and st != "skipped" and not retryable(d)):
                memo_dead[d] = st in DEAD
            else:
                memo_dead[d] = any(dead(x) for x in deps_of(d))
        return memo_dead[d]

    def held(d):
        """d waits for its owner (or stays open, ready), or builds on a lane that does: nothing in
        this epoch lands it, so its dependents wait for a later relaunch."""
        if d not in memo_held:
            st = status(d)
            if st in SATISFIED or d in running:
                memo_held[d] = False
            elif st in WAITING and not retryable(d):
                memo_held[d] = True
            else:
                memo_held[d] = any(held(x) for x in deps_of(d))
        return memo_held[d]

    # This worker claimed a lane in this epoch that it is not running (the answer was lost on the way
    # to the workflow): offer it again before anything else.
    for s in running:
        if claim(s).get("worker") == a.worker and s not in holding:
            return claim_answer(s, dict(states.get(s) or {}), bool(claim(s).get("retried")), reclaimed=True)
    pending, waiting_owner, skipped = [], [], []
    for l in lanes:
        s = l["slug"]
        st = status(s)
        ds = l.get("deps", [])
        retried = retryable(s) and claim(s).get("epoch") != a.epoch
        if s in running or worked(s):
            continue
        # A skipped lane runs after all once no dep of it is dead any more (retried, or landed by hand).
        recovered = st == "skipped" and not retried and not any(dead(d) for d in ds)
        if st in FINISHED and not retried and not recovered:
            continue
        deads = [d for d in ds if dead(d)]
        if deads:
            update_state(a.run, s, {"status": "skipped", "notes": "deps did not land: " + ", ".join(deads)})
            states[s] = dict(states.get(s) or {}, status="skipped")
            skipped.append(s)
            continue
        if any(held(d) for d in ds):
            waiting_owner.append(s)
            continue
        if not all(status(d) in SATISFIED for d in ds):
            pending.append(s)
            continue
        if next((r for r in running if conflict(l, by[r])), None):
            pending.append(s)
            continue
        if (run_dir(a.run) / "DRAIN").exists() and not (states.get(s) or {}).get("worktree"):
            pending.append(s)
            continue
        prev = dict(states.get(s) or {})
        update_state(a.run, s, {"claim": {"worker": a.worker, "epoch": a.epoch, "ts": round(now()), "retried": retried},
                                **({"status": "active"} if retried or recovered else {})})
        return claim_answer(s, prev, retried, skipped=skipped)
    if not running and not pending:
        return {"done": True, "skipped": skipped, "waiting_owner": waiting_owner}
    if not running and (run_dir(a.run) / "DRAIN").exists():
        return {"done": True, "drain": True, "skipped": skipped, "pending": pending}
    return None


def cmd_claim(a):
    """Claim the next ready lane of a dependency-graph run for a worker, waiting up to --wait.

    Prints {lane, prev (its saved state), retried}, {done: true} when nothing is left to claim and
    nothing runs, {wait: true} at the deadline, or {stop: true}. --done records the lanes the
    worker finished (slug=status,...) in the same call.
    """
    check(a.worker, NAME_RE, "worker")
    check(a.epoch, NAME_RE, "epoch")
    plan = run_plan(a.run)
    if "lanes" not in plan:
        raise SystemExit(f"{run_dir(a.run)}/plan.json is not a dependency-graph plan (it needs lanes)")
    retry = {x for x in (a.retry or "").split(",") if x}
    holding = {x for x in (a.holding or "").split(",") if x and x != "-"}
    # Finished lanes are recorded first, whatever happens next (a STOP included).
    with flock(run_dir(a.run) / ".claim.lock"):
        record_done(a)
    if a.record_only:
        out({"recorded": True})
        return
    deadline = now() + wait_secs(a.wait)
    while True:
        if stop_requested(a.run):
            out({"stop": True})
            return
        with flock(run_dir(a.run) / ".claim.lock"):
            res = claim_once(a, plan, retry, holding)
        if res:
            out(res)
            return
        if now() >= deadline:
            out({"wait": True})
            return
        time.sleep(POLL)


# ---- profile -------------------------------------------------------------

# The engine's roles, each run as a slim lw-<role> agent type, and the ones a helper may run as.
AGENT_ROLES = ("coord", "deliver", "merge", "impl", "review", "runner", "scout", "brief")
HELPER_ROLES = ("scout", "runner")


def resolve_profile(file):
    """Read a project's profile, inline its @file references and fill in the defaults.

    String values that start with "@" name a file relative to the profile's directory (prompt
    fragments live in .lanewright/prompts/). Relative paths resolve from the project directory:
    the parent of .lanewright/, else the profile's own directory.
    """
    f = Path(file).resolve()
    proj = f.parent.parent if f.parent.name == ".lanewright" else f.parent
    prof = json.loads(f.read_text(encoding="utf-8"))

    def inline(v):
        if isinstance(v, str) and v.startswith("@"):
            return (f.parent / v[1:]).read_text(encoding="utf-8").strip("\n")
        if isinstance(v, dict):
            return {k: inline(x) for k, x in v.items()}
        if isinstance(v, list):
            return [inline(x) for x in v]
        return v

    prof = inline(prof)

    def absp(v):
        return str((proj / v).resolve()) if v and not os.path.isabs(v) else v

    errs = []
    if not isinstance(prof.get("repo"), str) or not REPO_RE.fullmatch(prof["repo"]):
        errs.append("repo must be owner/name of the GitHub repository")
    prof["root"] = absp(prof.get("root") or ".")
    if not (Path(prof["root"]) / ".git").exists():
        errs.append(f"root {prof['root']} is not a git checkout")
    prof["worktrees"] = absp(prof.get("worktrees")) or prof["root"] + "-worktrees"
    prof["state"] = absp(prof.get("state")) or prof["worktrees"] + "/.lanewright"
    if prof.get("toolsDir"):
        prof["toolsDir"] = absp(prof["toolsDir"])
    paths = prof.setdefault("paths", {})
    for k, v in list(paths.items()):
        if not NAME_RE.fullmatch(k) or not isinstance(v, str):
            errs.append(f"bad paths entry {k!r}")
        else:
            paths[k] = absp(v)
    skills = prof.setdefault("skills", {})
    if skills.get("dir"):
        skills["dir"] = absp(skills["dir"])
    prof.setdefault("base", "main")
    prof.setdefault("branch", "wf/{slug}")
    if "{slug}" not in prof["branch"]:
        errs.append("branch must contain {slug}")
    w = prof.get("worktreeSetupWait")
    if w is not None and not (isinstance(w, (int, float)) and not isinstance(w, bool) and 1 <= w <= 540):
        errs.append("worktreeSetupWait must be a number of seconds from 1 to 540 (agents' Bash calls end at 600)")
    if prof.get("branchPattern"):
        try:
            re.compile(prof["branchPattern"])
        except re.error as e:
            errs.append(f"branchPattern: {e}")
    prof.setdefault("requiredChecks", [])
    prof.setdefault("helpers", {})
    for name, h in prof["helpers"].items():
        if not NAME_RE.fullmatch(name) or name == "merge":
            errs.append(f"bad helper name {name!r}")
        if not isinstance(h, dict) or not isinstance(h.get("describe"), str):
            errs.append(f"helper {name}: needs a describe line")
        elif h.get("role") is not None and h.get("role") not in HELPER_ROLES:
            errs.append(f"helper {name}: role must be one of {', '.join(HELPER_ROLES)} (or name a project agentType)")
    at = prof.get("agentTypes") or {}
    if not isinstance(at, dict) or any(r not in AGENT_ROLES or not (t is None or (isinstance(t, str) and t.strip()) or
                                                                    (isinstance(t, list) and all(isinstance(x, str) and x.strip() for x in t)))
                                       for r, t in at.items()):
        errs.append(f"agentTypes maps a role ({', '.join(AGENT_ROLES)}) to a type name, a list of them, or [] (the default subagent, every tool)")
    prof.setdefault("integrate", "squash")
    if prof["integrate"] not in INTEGRATE_MODES:
        errs.append(f"integrate must be one of {', '.join(INTEGRATE_MODES)}")
    try:
        gates = normalize_gates(prof["gates"]) if prof.get("gates") is not None else []
    except (TypeError, AttributeError, ValueError):
        gates = []
        errs.append("gates must be a list of gate names or {kind, ...} objects")
    names = set()
    for g in gates:
        if g.get("kind") not in GATE_KINDS:
            errs.append(f"gate {g.get('name')!r}: kind must be one of {', '.join(GATE_KINDS)}")
        if not isinstance(g.get("name"), str) or not NAME_RE.fullmatch(g["name"]) or g["name"] in names:
            errs.append(f"gate {g.get('name')!r}: needs a unique simple name")
        names.add(g.get("name"))
        if g.get("kind") == "local" and not (isinstance(g.get("run"), str) and g["run"].strip()):
            errs.append(f"gate {g.get('name')!r}: a local gate needs a run command")
        if prof["integrate"] == "local" and g.get("kind") in ("ci", "threads"):
            errs.append(f"gate {g.get('name')!r}: {g['kind']} gates need GitHub PRs; local mode has none")
    if prof.get("gates") is not None:
        prof["gates"] = gates  # unset: each run gets its mode's default (CI; none when local)
    prof.setdefault("text", {})
    prof["cli"] = str(Path(__file__).resolve())
    prof["profileFile"] = str(f)
    return prof, errs


PLUGIN_AGENTS = Path(__file__).resolve().parents[2] / "agents"  # tests/reference/ -> plugin root


def agent_front(text):
    """The frontmatter fields of an agent definition (name, tools, model, maxTurns)."""
    m = re.match(r"---\n(.*?)\n---", text, re.S)
    return dict(l.split(": ", 1) for l in (m.group(1).splitlines() if m else []) if ": " in l)


def cmd_agents(a):
    """List the slim agent types lanewright ships, or copy them into a project's .claude/agents
    (--install), for sessions that run the engine without the plugin installed."""
    shipped = sorted(PLUGIN_AGENTS.glob("lw-*.md"))
    rows = [{k: f.get(k) for k in ("name", "tools", "model", "maxTurns")} for f in (agent_front(p.read_text()) for p in shipped)]
    if not a.install:
        out({"agents": rows, "dir": str(PLUGIN_AGENTS)})
        return
    root = Path(a.dir) if a.dir else (Config.need_repo() / ".claude" / "agents")
    root.mkdir(parents=True, exist_ok=True)
    done = {"installed": [], "updated": [], "unchanged": [], "kept": []}
    # What the last install wrote, per file: a copy still equal to it is a stale shipped copy (update
    # it); one that differs was edited in the project (a model, a turn cap): never overwritten unasked.
    record_f = root / ".lanewright-agents.json"
    record = read_json(record_f, {}) or {}
    digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
    for p in shipped:
        dst, text = root / p.name, p.read_text()
        if dst.exists() and dst.read_text() == text:
            done["unchanged"].append(p.stem)
        elif dst.exists() and not a.force and record.get(p.name) != digest(dst.read_text()):
            done["kept"].append(p.stem)
            continue
        else:
            done["updated" if dst.exists() else "installed"].append(p.stem)
            write_atomic(dst, text)
        record[p.name] = digest(text)
    write_atomic(record_f, json.dumps(record, indent=1, sort_keys=True))
    note = "start a new session so it lists them"
    if done["kept"]:
        note += "; kept were edited in the project: pass --force to replace them"
    out(dict(done, dir=str(root), note=note))


def cmd_profile(a):
    prof, errs = resolve_profile(a.file)
    if errs:
        out({"ok": False, "errors": errs})
        sys.exit(1)
    if a.write:
        st = Path(prof["state"])
        st.mkdir(parents=True, exist_ok=True)
        write_atomic(st / "profile.json", json.dumps(prof, ensure_ascii=False, indent=1))
    out(prof if not a.quiet else {"ok": True, "state": prof["state"], "cli": prof["cli"]})


def cmd_validate(a):
    plan = json.loads(Path(a.plan).read_text(encoding="utf-8"))
    errs = validate(plan)
    out({"ok": not errs, "errors": errs})
    if errs:
        sys.exit(1)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--state", default=os.environ.get("LW_STATE"), help="the state dir holding profile.json and the runs (or LW_STATE)")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add(name, fn, run=True):
        sp = sub.add_parser(name)
        if run:
            sp.add_argument("--run", required=True)
        sp.set_defaults(fn=fn)
        return sp

    s = add("send", cmd_send)
    s.add_argument("--lane", required=True)
    s.add_argument("--box", required=True)
    s.add_argument("--kind", required=True)
    s.add_argument("--data", help="JSON object, or - for stdin")
    s.add_argument("--set", action="extend", nargs="+", help="also update lane state: key=value [key=value ...]")
    s.add_argument("--once", action="store_true", help="send nothing if the box's newest message is already of this kind")

    s = add("recv", cmd_recv)
    s.add_argument("--lane", required=True)
    s.add_argument("--box", required=True)
    s.add_argument("--after", type=int, help="explicit seq; omit to consume from the box cursor")
    s.add_argument("--peek", action="store_true", help="read from the cursor without advancing it")
    s.add_argument("--wait", type=float, default=0)

    s = add("drain", cmd_drain)
    s.add_argument("--lane", required=True)
    s.add_argument("--box", required=True)
    s.add_argument("--kinds", help="comma-separated kinds to discard; default all")
    s.add_argument("--history", action="store_true", help="also retire messages of these kinds already read")

    s = add("state", cmd_state)
    s.add_argument("--lane", required=True)
    s.add_argument("--set", action="extend", nargs="+", help="key=value [key=value ...]")

    add("status", cmd_status)

    s = add("ask", cmd_ask)
    s.add_argument("--from", dest="sender", required=True, help="<lane>/<role>")
    s.add_argument("--type", required=True)
    s.add_argument("--question", required=True, help="text, or - for stdin")
    s.add_argument("--worktree")
    s.add_argument("--wait", type=float, default=MAX_WAIT)
    s.add_argument("--nowait", action="store_true")

    s = add("answer-wait", cmd_answer_wait)
    s.add_argument("--id", required=True)
    s.add_argument("--wait", type=float, default=MAX_WAIT)

    s = add("answer", cmd_answer)
    s.add_argument("--id", required=True)
    s.add_argument("--text", help="answer text; omit or - for stdin")

    s = add("take", cmd_take)
    s.add_argument("--broker", choices=BROKERS, default="helper")
    s.add_argument("--epoch", default="1")
    s.add_argument("--requeue", action="store_true", help="first call of a broker instance: re-serve unanswered requests an earlier instance took")
    s.add_argument("--ack", help="ids (comma-separated, or -) the workflow received from the last take that returned events; other delivered ids are re-served")
    s.add_argument("--tracks", default="")
    s.add_argument("--wait", type=float, default=MAX_WAIT)
    s.add_argument("--requeue-ids", help="ids this workflow received but could not answer: put them back to be served again")

    s = add("request", cmd_request)
    s.add_argument("--id", required=True)

    s = add("lock", cmd_lock)
    s.add_argument("action", choices=["acquire", "release"])
    s.add_argument("--name", default="merge")
    s.add_argument("--owner", required=True)
    s.add_argument("--wait", type=float, default=MAX_WAIT)
    s.add_argument("--stale-min", type=float, default=180)
    s.add_argument("--force", action="store_true")

    s = add("barrier", cmd_barrier)
    s.add_argument("--epoch", default="1")
    s.add_argument("--wave", required=True)
    s.add_argument("--track", required=True)
    s.add_argument("--tracks", required=True)
    s.add_argument("--wait", type=float, default=MAX_WAIT)

    s = add("finish-track", cmd_finish_track)
    s.add_argument("--epoch", default="1")
    s.add_argument("--track", required=True)

    s = add("stop", cmd_stop)
    s.add_argument("--drain", action="store_true", help="let lanes under way finish; a lane without a worktree refuses to start")

    add("resume", cmd_resume)

    s = add("worktree", cmd_worktree)
    s.add_argument("--lane", required=True)
    s.add_argument("--branch", help="the lane's branch (default: the one in its state, else the profile's branch template)")
    s.add_argument("--review", action="store_true", help="the detached review worktree, moved to origin/<branch>")
    s.add_argument("--remove", action="store_true")

    s = add("pr-state", cmd_pr_state, run=False)
    s.add_argument("--pr", required=True, type=int)

    s = add("ci-wait", cmd_ci_wait)
    s.add_argument("--head", required=True)
    s.add_argument("--wait", type=float, default=MAX_WAIT)
    s.add_argument("--broker", choices=BROKERS, help="refresh that broker's alive marker while waiting")

    s = add("gate", cmd_gate)
    s.add_argument("--lane", required=True)
    s.add_argument("--head", required=True)
    s.add_argument("--pr", type=int)
    s.add_argument("--gates", required=True, help="comma-separated gate names from the profile, checked in order")
    s.add_argument("--rerun", action="store_true", help="forget the finished result of local gates on this head and run them again")
    s.add_argument("--wait", type=float, default=MAX_WAIT)
    s.add_argument("--broker", choices=BROKERS, help="refresh that broker's alive marker while waiting")

    s = add("head-check", cmd_head_check)
    s.add_argument("--lane", required=True)
    s.add_argument("--approved", required=True, help="the head the reviewer (or the owner) approved")
    s.add_argument("--head", required=True, help="the head now on the branch")

    s = add("owner-approve", cmd_owner_approve)
    s.add_argument("--lane", required=True)
    s.add_argument("--pr", type=int, default=0)
    s.add_argument("--head", required=True)

    add("ensure-base", cmd_ensure_base)

    s = add("local-merge", cmd_local_merge)
    s.add_argument("--lane", required=True)
    s.add_argument("--head")
    s.add_argument("--message")

    s = add("stopcheck", cmd_stopcheck, run=False)
    s.add_argument("paths", nargs="*")

    s = add("pause", cmd_pause, run=False)
    s.add_argument("--secs", type=float, required=True)
    s.add_argument("--run", help="with --broker: refresh that broker's alive marker while pausing")
    s.add_argument("--broker", choices=BROKERS)

    s = add("validate", cmd_validate, run=False)
    s.add_argument("plan")

    s = add("graph", cmd_graph, run=False)
    s.add_argument("plan")

    s = add("claim", cmd_claim)
    s.add_argument("--worker", required=True)
    s.add_argument("--epoch", default="1")
    s.add_argument("--done", help="lanes this worker finished since its last claim: slug=status,...")
    s.add_argument("--retry", help="comma-separated slugs to run again although their state says they ended")
    s.add_argument("--record-only", action="store_true", help="only record --done; claim nothing")
    s.add_argument("--holding", help="lanes this worker is running (comma-separated, or -); its other open claims are offered again")
    s.add_argument("--wait", type=float, default=MAX_WAIT)

    s = add("release-worker", cmd_release_worker)
    s.add_argument("--worker", required=True)
    s.add_argument("--epoch", default="1")

    s = add("agents", cmd_agents, run=False)
    s.add_argument("--install", action="store_true", help="copy the agent types into the project (default <root>/.claude/agents)")
    s.add_argument("--dir", help="install into this directory instead")
    s.add_argument("--force", action="store_true", help="replace installed copies that differ from the shipped ones")

    s = add("profile", cmd_profile, run=False)
    s.add_argument("--file", default=".lanewright/profile.json", help="the project's profile (default .lanewright/profile.json)")
    s.add_argument("--write", action="store_true", help="also write the resolved profile to <state>/profile.json")
    s.add_argument("--quiet", action="store_true", help="print only ok, state and cli")

    a = p.parse_args(argv)
    if a.state:
        Config.load(a.state)
    elif a.fn not in (cmd_profile, cmd_validate, cmd_pause, cmd_graph) and not (a.fn is cmd_agents and (not a.install or a.dir)):
        raise SystemExit("--state (or LW_STATE) is required: the state dir that `lw profile --write` printed")
    global _STOP_RUN
    _STOP_RUN = getattr(a, "run", None)
    a.fn(a)


if __name__ == "__main__":
    main()
