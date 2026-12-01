"""Gates, owner approval, integration bases and local mode, against a local bare origin and a fake gh."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "cli" / "lw.py"
GIT_ENV = dict(GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")

# A stand-in for the gh CLI: answers from JSON files in $FAKE_GH, and refuses GraphQL like some
# environments do.
FAKE_GH = r'''#!/usr/bin/env python3
import json, os, sys
d = os.environ["FAKE_GH"]
args = sys.argv[1:]
if args[:2] == ["api", "graphql"]:
    sys.stderr.write("HTTP 403: GitHub GraphQL is not available")
    sys.exit(1)
path = args[1]
key = path.replace("/", "_").replace("?", "_")
f = os.path.join(d, key + ".json")
if not os.path.exists(f):
    sys.stderr.write("HTTP 404: " + path)
    sys.exit(1)
sys.stdout.write(open(f).read())
'''



def procs_running(cmdline, under):
    """Pids of live processes whose /proc cmdline is exactly cmdline (NUL separated) and whose
    working directory is under the given directory (this test's own, not another run's)."""
    found = []
    for p in Path("/proc").glob("[0-9]*"):
        try:
            if ((p / "cmdline").read_bytes() == cmdline and (p / "stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
                    and os.path.realpath(p / "cwd").startswith(os.path.realpath(under))):
                found.append(int(p.name))
        except (OSError, IndexError):
            pass
    return found

class GateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.fake = self.base / "fakegh"
        self.fake.mkdir()
        gh = self.base / "gh"
        gh.write_text(FAKE_GH)
        gh.chmod(0o755)
        self.env = dict(os.environ, LW_POLL="0.05", LW_CI_POLL="0.05", LW_GH=str(gh), FAKE_GH=str(self.fake), **GIT_ENV)

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args, cwd=None):
        return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=self.env).stdout.strip()

    def cli(self, *args, check=True, cwd=None):
        r = subprocess.run([sys.executable, str(SCRIPT), *args], text=True, capture_output=True, env=self.env, cwd=cwd)
        if check and r.returncode:
            self.fail(f"{args}: {r.stderr or r.stdout}")
        return json.loads(r.stdout) if r.stdout.strip() else None

    def project(self, profile):
        origin = self.base / "origin.git"
        self.git("init", "-q", "--bare", "-b", "main", str(origin))
        proj = self.base / "proj"
        self.git("clone", "-q", str(origin), str(proj))
        (proj / "a.txt").write_text("one\ntwo\nthree\n")
        self.git("add", "a.txt", cwd=proj)
        self.git("commit", "-q", "-m", "init", cwd=proj)
        self.git("push", "-q", "origin", "HEAD:main", cwd=proj)
        (proj / ".lanewright").mkdir()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps(dict({"repo": "acme/widgets"}, **profile)))
        prof = self.cli("profile", "--write", cwd=proj)
        self.env["LW_STATE"] = prof["state"]
        self.proj, self.prof = proj, prof
        return prof

    def fake_gh(self, path, obj):
        (self.fake / (path.replace("/", "_").replace("?", "_") + ".json")).write_text(json.dumps(obj))

    def commit_in(self, wt, name, text, msg):
        (Path(wt) / name).write_text(text)
        self.git("add", name, cwd=wt)
        self.git("commit", "-q", "-m", msg, cwd=wt)
        return self.git("rev-parse", "HEAD", cwd=wt)

    # ---- profile -------------------------------------------------------------

    def test_profile_gate_defaults_and_errors(self):
        prof = self.project({})
        self.assertEqual((prof["integrate"], "gates" in prof), ("squash", False), "unset gates: each run gets its mode's default")
        (self.proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "integrate": "local",
            "gates": ["ci", {"kind": "local"}, {"kind": "nope", "name": "x"}, {"kind": "local", "name": "x", "run": "true"}]}))
        r = self.cli("profile", cwd=self.proj, check=False)
        self.assertEqual(r["errors"], [
            "gate 'ci': ci gates need GitHub PRs; local mode has none",
            "gate 'local': a local gate needs a run command",
            "gate 'x': kind must be one of ci, threads, local, owner-approval",
            "gate 'x': needs a unique simple name"])
        (self.proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "integrate": "local"}))
        self.assertNotIn("gates", self.cli("profile", cwd=self.proj))

    def test_validate_modes(self):
        self.project({"gates": ["ci"]})
        plan = {"tracks": ["A"], "integrate": "pr-only", "waves": [{"lanes": [
            {"slug": "a", "track": "A", "issues": [1]},
            {"slug": "b", "track": "A", "issues": [2], "deps": ["a"], "gates": ["verify"]}]}]}
        p = self.base / "plan.json"
        p.write_text(json.dumps(plan))
        errs = self.cli("validate", str(p), check=False)["errors"]
        self.assertTrue(any(e.startswith("b: pr-only runs merge nothing") for e in errs), errs)
        self.assertIn("b: unknown gate 'verify'", errs)
        p.write_text(json.dumps(dict(plan, integrate="yolo", base="bad base")))
        errs = self.cli("validate", str(p), check=False)["errors"]
        self.assertIn("integrate must be one of squash, pr-only, local", errs)
        self.assertIn("bad base 'bad base'", errs)

    # ---- ci and threads --------------------------------------------------------

    def test_ci_gate(self):
        self.project({"requiredChecks": ["test"]})
        head = "a" * 40
        runs = f"repos/acme/widgets/commits/{head}/check-runs?per_page=100&page=1"
        self.fake_gh(f"repos/acme/widgets/commits/{head}/status?per_page=100", {"statuses": []})
        self.fake_gh(runs, {"check_runs": [{"id": 1, "name": "test (linux)", "status": "in_progress"}]})
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "5", "--head", head, "--gates", "ci", "--wait", "0")
        self.assertEqual(r["state"], "pending")
        self.fake_gh(runs, {"check_runs": [{"id": 1, "name": "test (linux)", "status": "completed", "conclusion": "success"}]})
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--pr", "5", "--head", head, "--gates", "ci", "--wait", "0")["state"], "pass")
        self.fake_gh(runs, {"check_runs": [{"id": 2, "name": "lint", "status": "completed", "conclusion": "success"}]})
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "5", "--head", head, "--gates", "ci", "--wait", "0")
        self.assertEqual((r["state"], r["gates"][0]["missing"]), ("pending", ["test"]))
        self.fake_gh(runs, {"check_runs": [{"id": 3, "name": "test", "status": "completed", "conclusion": "failure",
                                            "details_url": "https://github.com/acme/widgets/actions/runs/11/job/22"}]})
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "5", "--head", head, "--gates", "ci", "--wait", "0")
        self.assertEqual((r["state"], r["gate"], r["result"]["failed"][0]["run_id"]), ("fail", "ci", "11"))

    def test_threads_gate_falls_back_to_rest_when_graphql_is_refused(self):
        self.project({"gates": ["ci", "threads"]})
        threads = "repos/acme/widgets/pulls/5/ccr/review_threads"
        self.fake_gh(threads, [{"id": "T1", "isResolved": True}, {"id": "T2", "isResolved": False, "path": "a.go", "line": 3}])
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "5", "--head", "b" * 40, "--gates", "threads", "--wait", "0")
        self.assertEqual((r["state"], r["gate"], [t["id"] for t in r["result"]["threads"]]), ("fail", "threads", ["T2"]))
        self.fake_gh(threads, [])
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--pr", "5", "--head", "b" * 40, "--gates", "threads", "--wait", "0")["state"], "pass")

    def test_gates_need_a_pr_and_known_names(self):
        self.project({})
        r = subprocess.run([sys.executable, str(SCRIPT), "gate", "--run", "r", "--lane", "a", "--head", "c" * 40, "--gates", "ci"],
                           capture_output=True, text=True, env=self.env)
        self.assertIn("--pr is required", r.stderr)
        r = subprocess.run([sys.executable, str(SCRIPT), "gate", "--run", "r", "--lane", "a", "--pr", "1", "--head", "c" * 40, "--gates", "zz"],
                           capture_output=True, text=True, env=self.env)
        self.assertIn("unknown gate 'zz'", r.stderr)

    # ---- local gates -----------------------------------------------------------

    def test_local_gate_runs_once_per_head_in_its_own_worktree(self):
        self.project({"gates": [{"kind": "local", "name": "verify", "setup": "echo set > .setup",
                                 "run": "test -f .setup && grep -q two a.txt && echo ran >> ../verify-runs"}]})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        head = self.commit_in(wt, "b.txt", "x\n", "b")
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", head, "--gates", "verify", "--wait", "10")
        self.assertEqual(r["state"], "pass", r)
        self.assertTrue((Path(self.prof["worktrees"]) / "gate-a" / "b.txt").exists(), "ran on the head")
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", head, "--gates", "verify", "--wait", "10")
        self.assertEqual(r["state"], "pass")
        self.assertEqual((Path(self.prof["worktrees"]) / "verify-runs").read_text(), "ran\n", "a finished head is never rerun")
        (Path(wt) / "a.txt").write_text("one\n")
        self.git("commit", "-q", "-am", "drop two", cwd=wt)
        head2 = self.git("rev-parse", "HEAD", cwd=wt)
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", head2, "--gates", "verify", "--wait", "10")
        self.assertEqual((r["state"], r["gate"]), ("fail", "verify"), r)
        self.assertIn("exit 1", Path(r["result"]["file"]).read_text())

    def test_local_gate_reports_pending_while_running(self):
        self.project({"gates": [{"kind": "local", "name": "slow", "run": "sleep 2"}]})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        head = self.git("rev-parse", "HEAD", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", head, "--gates", "slow", "--wait", "0")
        self.assertEqual((r["state"], r["gates"][0].get("started")), ("pending", "slow"))
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", head, "--gates", "slow", "--wait", "0")
        self.assertEqual((r["state"], r["gates"][0].get("running")), ("pending", "slow"))
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--head", head, "--gates", "slow", "--wait", "10")["state"], "pass")

    # ---- owner approval --------------------------------------------------------

    def test_owner_approval_gate(self):
        self.project({"gates": ["ci", {"kind": "owner-approval", "name": "owner"}]})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        head = self.commit_in(wt, "b.txt", "x\n", "b")
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "7", "--head", head, "--gates", "owner", "--wait", "0")
        self.assertEqual(r["state"], "awaiting_owner")
        bad = subprocess.run([sys.executable, str(SCRIPT), "owner-approve", "--run", "r", "--lane", "a", "--pr", "7", "--head", "abc"],
                             capture_output=True, text=True, env=self.env)
        self.assertNotEqual(bad.returncode, 0)
        self.cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        ap = self.cli("owner-approve", "--run", "r", "--lane", "a", "--pr", "7", "--head", head)
        self.assertEqual((ap["approved"], ap["merger_alive"]), (True, True))
        got = self.cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        self.assertEqual((got["events"][0]["from"], json.loads(got["events"][0]["question"])), ("a/owner", {"pr": 7, "head": head}))
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--pr", "7", "--head", head, "--gates", "owner", "--wait", "0")["state"], "pass")
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--pr", "8", "--head", head, "--gates", "owner", "--wait", "0")["state"],
                         "awaiting_owner", "another PR is not approved")
        # A push the owner has not seen needs a new approval ...
        head2 = self.commit_in(wt, "c.txt", "y\n", "more")
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "7", "--head", head2, "--gates", "owner", "--wait", "0")
        self.assertEqual(r["state"], "awaiting_owner")
        # ... but a clean branch update GitHub made keeps the approval.
        self.git("reset", "-q", "--hard", head, cwd=wt)
        main_wt = self.base / "mainwt"
        self.git("clone", "-q", str(self.base / "origin.git"), str(main_wt))
        self.commit_in(main_wt, "m.txt", "m\n", "main moves")
        self.git("push", "-q", "origin", "HEAD:main", cwd=main_wt)
        self.git("fetch", "-q", "origin", cwd=wt)
        env = dict(self.env, GIT_COMMITTER_NAME="GitHub")
        subprocess.run(["git", "merge", "-q", "--no-ff", "origin/main", "-m", "Merge branch 'main' into wf/a"], cwd=wt, check=True, env=env, capture_output=True)
        upd = self.git("rev-parse", "HEAD", cwd=wt)
        self.git("push", "-q", "-f", "origin", "wf/a", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "7", "--head", upd, "--gates", "owner", "--wait", "0")
        self.assertEqual((r["state"], r["gates"][0].get("branch_update")), ("pass", True), r)

    # ---- integration branch and local mode ----------------------------------------

    def test_ensure_base_creates_the_integration_branch(self):
        self.project({})
        run = Path(self.prof["state"]) / "r"
        run.mkdir(parents=True)
        (run / "plan.json").write_text(json.dumps({"base": "feat/big"}))
        r = self.cli("ensure-base", "--run", "r")
        self.assertEqual((r["base"], r["created"]), ("feat/big", True))
        self.assertTrue(self.git("ls-remote", str(self.base / "origin.git"), "refs/heads/feat/big"))
        self.assertFalse(self.cli("ensure-base", "--run", "r")["created"])
        wt = self.cli("worktree", "--run", "r", "--lane", "a")
        self.assertEqual(wt["behind_base"], 0)

    def test_local_mode_merges_without_a_checkout(self):
        self.project({"integrate": "local"})
        run = Path(self.prof["state"]) / "r"
        run.mkdir(parents=True)
        (run / "plan.json").write_text(json.dumps({"base": "lanes/r1"}))
        self.assertTrue(self.cli("ensure-base", "--run", "r")["created"])
        a = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        b = self.cli("worktree", "--run", "r", "--lane", "b")["worktree"]
        ha = self.commit_in(a, "a.txt", "one\nTWO\nthree\n", "a edits two")
        self.commit_in(b, "a.txt", "one\nzwei\nthree\n", "b edits two")
        rv = self.cli("worktree", "--run", "r", "--lane", "a", "--review")
        self.assertEqual(rv["head"], ha, "local mode reviews the local branch")
        self.assertEqual(self.cli("local-merge", "--run", "r", "--lane", "a", "--head", "0" * 40)["status"], "head_moved")
        m = self.cli("local-merge", "--run", "r", "--lane", "a", "--head", ha)
        self.assertEqual(m["status"], "merged")
        self.assertEqual(self.git("rev-parse", "lanes/r1", cwd=self.proj), m["merge_sha"])
        self.assertEqual(self.git("show", "lanes/r1:a.txt", cwd=self.proj), "one\nTWO\nthree")
        self.assertEqual(self.cli("state", "--run", "r", "--lane", "a")["status"], "merged")
        c = self.cli("local-merge", "--run", "r", "--lane", "b")
        self.assertEqual((c["status"], c["files"]), ("conflict", ["a.txt"]))
        self.assertEqual(self.cli("local-merge", "--run", "r", "--lane", "a")["noop"], True, "merging again changes nothing")
        # A base checked out in a worktree is refused: lanes merge into it with plumbing.
        self.git("worktree", "add", "-q", str(self.base / "co"), "lanes/r1", cwd=self.proj)
        r = self.cli("ensure-base", "--run", "r", check=False)
        self.assertFalse(r["ok"])

    # ---- review fixes ----------------------------------------------------------

    def test_default_gates_follow_the_run_mode(self):
        self.project({})
        run = Path(self.prof["state"]) / "r"
        run.mkdir(parents=True)
        (run / "plan.json").write_text(json.dumps({"integrate": "local", "base": "lanes/r"}))
        r = subprocess.run([sys.executable, str(SCRIPT), "gate", "--run", "r", "--lane", "a", "--head", "c" * 40, "--gates", "ci"],
                           capture_output=True, text=True, env=self.env)
        self.assertIn("unknown gate 'ci'; this run's gates: none", r.stderr, "a local run has no default CI gate")
        p = self.base / "plan.json"
        p.write_text(json.dumps({"tracks": ["A"], "integrate": "local", "waves": [{"lanes": [{"slug": "a", "track": "A", "issues": [1]}]}]}))
        self.assertTrue(self.cli("validate", str(p))["ok"])
        # A profile that names a CI gate cannot run locally.
        (self.proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "gates": ["ci"]}))
        prof = self.cli("profile", "--write", cwd=self.proj)
        self.assertIn("gate 'ci': ci gates need GitHub PRs; this run is local", self.cli("validate", str(p), check=False)["errors"])
        (run / "plan.json").write_text(json.dumps({"integrate": "squash"}))
        self.fake_gh(f"repos/acme/widgets/commits/{'c' * 40}/check-runs?per_page=100&page=1", {"check_runs": []})
        self.fake_gh(f"repos/acme/widgets/commits/{'c' * 40}/status?per_page=100", {"statuses": []})
        r = self.cli("gate", "--run", "r", "--lane", "a", "--pr", "1", "--head", "c" * 40, "--gates", "ci", "--wait", "0", check=False)
        self.assertEqual(r["gates"][0]["kind"], "ci", "results carry the gate's kind")

    def test_head_check_accepts_only_clean_updates(self):
        self.project({})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        approved = self.commit_in(wt, "b.txt", "x\n", "b")
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        main_wt = self.base / "mainwt"
        self.git("clone", "-q", str(self.base / "origin.git"), str(main_wt))
        self.commit_in(main_wt, "m.txt", "m\n", "main moves")
        self.git("push", "-q", "origin", "HEAD:main", cwd=main_wt)
        self.git("fetch", "-q", "origin", cwd=wt)
        hc = lambda head: self.cli("head-check", "--run", "r", "--lane", "a", "--approved", approved, "--head", head)
        # A clean merge of the base.
        self.git("merge", "-q", "--no-ff", "origin/main", "-m", "Merge branch 'main' into wf/a", cwd=wt)
        clean = self.git("rev-parse", "HEAD", cwd=wt)
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        self.assertTrue(hc(clean)["ok"])
        # The same merge with an extra edit: an evil merge.
        (Path(wt) / "b.txt").write_text("sneaky\n")
        self.git("commit", "-q", "-a", "--amend", "--no-edit", cwd=wt)
        evil = self.git("rev-parse", "HEAD", cwd=wt)
        self.git("push", "-q", "-f", "origin", "wf/a", cwd=wt)
        r = hc(evil)
        self.assertFalse(r["ok"])
        self.assertIn("automatic merge", r["reason"])
        # A plain commit after the approval.
        self.git("reset", "-q", "--hard", clean, cwd=wt)
        plain = self.commit_in(wt, "c.txt", "y\n", "more")
        self.git("push", "-q", "-f", "origin", "wf/a", cwd=wt)
        self.assertIn("not a merge of the base", hc(plain)["reason"])
        self.assertTrue(hc(approved)["same"])

    def test_head_check_refuses_a_hand_resolved_conflict(self):
        self.project({})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        approved = self.commit_in(wt, "a.txt", "one\nLANE\nthree\n", "lane edits two")
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        main_wt = self.base / "mainwt"
        self.git("clone", "-q", str(self.base / "origin.git"), str(main_wt))
        self.commit_in(main_wt, "a.txt", "one\nMAIN\nthree\n", "main edits two")
        self.git("push", "-q", "origin", "HEAD:main", cwd=main_wt)
        self.git("fetch", "-q", "origin", cwd=wt)
        subprocess.run(["git", "merge", "-q", "origin/main"], cwd=wt, capture_output=True, env=self.env)
        (Path(wt) / "a.txt").write_text("one\nRESOLVED\nthree\n")
        self.git("commit", "-q", "-am", "Merge branch 'main' into wf/a", cwd=wt)
        head = self.git("rev-parse", "HEAD", cwd=wt)
        self.git("push", "-q", "origin", "wf/a", cwd=wt)
        r = self.cli("head-check", "--run", "r", "--lane", "a", "--approved", approved, "--head", head)
        self.assertFalse(r["ok"])

    def test_local_gate_stops_an_older_heads_check_and_reruns_on_request(self):
        self.project({"gates": [{"kind": "local", "name": "verify",
                                 "run": "if test -f slow; then sleep 2; echo OLD >> ../old-finished; fi; echo run >> ../verify-runs; test -f ok"}]})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        ha = self.commit_in(wt, "slow", "", "slow head")
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", ha, "--gates", "verify", "--wait", "0")
        self.assertEqual(r["state"], "pending")
        pid_a = json.loads(next((Path(self.prof["state"]) / "r" / "lanes" / "a" / "gates").glob(f"verify-{ha[:12]}.pid")).read_text())["pid"]
        self.git("rm", "-q", "slow", cwd=wt)
        self.git("commit", "-q", "-m", "fast head", cwd=wt)
        hb = self.git("rev-parse", "HEAD", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", hb, "--gates", "verify", "--wait", "10")
        self.assertEqual(r["state"], "fail", "no ok file yet")
        time.sleep(0.3)
        self.assertFalse(os.path.exists(f"/proc/{pid_a}") and open(f"/proc/{pid_a}/stat").read().split()[2] != "Z",
                         "the older head's check was stopped")
        time.sleep(2.5)
        self.assertFalse((Path(self.prof["worktrees"]) / "old-finished").exists(),
                         "the command under timeout (its own process group) was stopped too")
        (Path(self.prof["worktrees"]) / "gate-a" / "ok").write_text("")
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--head", hb, "--gates", "verify", "--wait", "0")["state"], "fail",
                         "a finished result is kept")
        # --rerun forgets the result (the check runs again; the worktree reset drops the ok file).
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", hb, "--gates", "verify", "--rerun", "--wait", "10")
        self.assertEqual(r["state"], "fail")
        self.assertEqual((Path(self.prof["worktrees"]) / "verify-runs").read_text().count("run"), 2, "ran again")
        bad = subprocess.run([sys.executable, str(SCRIPT), "gate", "--run", "r", "--lane", "a", "--head", "../x", "--gates", "verify"],
                             capture_output=True, text=True, env=self.env)
        self.assertIn("--head must be a commit sha", bad.stderr)

    def test_rerun_stops_a_running_check_first(self):
        self.project({"gates": [{"kind": "local", "name": "verify", "run": "echo start >> ../log; sleep 1; echo end >> ../log"}]})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        h = self.commit_in(wt, "f", "x", "head")
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--head", h, "--gates", "verify", "--wait", "0")["state"], "pending")
        time.sleep(0.3)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", h, "--gates", "verify", "--rerun", "--wait", "10")
        self.assertEqual(r["state"], "pass")
        time.sleep(1.2)
        self.assertEqual((Path(self.prof["worktrees"]) / "log").read_text(), "start\nstart\nend\n", "the first copy was stopped")

    def test_gate_kills_only_its_own_checks(self):
        self.project({"gates": [{"kind": "local", "name": "verify", "run": "true"}]})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        h = self.commit_in(wt, "f", "x", "head")
        gates = Path(self.prof["state"]) / "r" / "lanes" / "a" / "gates"
        gates.mkdir(parents=True, exist_ok=True)
        other = subprocess.Popen(["sleep", "30"], start_new_session=True)
        self.addCleanup(lambda: (other.kill(), other.wait()))
        # An older head's check finished long ago and its pid now leads another session.
        (gates / "verify-0123456789ab.pid").write_text(json.dumps({"pid": other.pid, "started": "Mon Jan  1 00:00:00 2001"}))
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", h, "--gates", "verify", "--wait", "10")
        self.assertEqual(r["state"], "pass")
        self.assertIsNone(other.poll(), "an unrelated session is never killed")
        self.assertFalse((gates / "verify-0123456789ab.pid").exists(), "the older head's pid file is forgotten")

    def test_local_gate_works_without_procps(self):
        fake = Path(self.tmp.name) / "bin"
        fake.mkdir()
        for d in os.environ["PATH"].split(os.pathsep):
            for f in Path(d).glob("*") if Path(d).is_dir() else []:
                if f.name not in ("pkill", "pgrep", "ps") and not (fake / f.name).exists():
                    (fake / f.name).symlink_to(f)
        self.env["PATH"] = str(fake)
        self.project({"gates": [{"kind": "local", "name": "verify",
                                 "run": "echo start >> ../log; if test -f slow; then sleep 31; fi; true"}]})
        self.addCleanup(lambda: [os.kill(p, 9) for p in procs_running(b"sleep\x0031\x00", self.tmp.name)])
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        ha = self.commit_in(wt, "slow", "", "slow head")
        for _ in range(2):
            self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--head", ha, "--gates", "verify", "--wait", "0")["state"], "pending")
            time.sleep(0.3)
        log = Path(self.prof["worktrees"]) / "log"
        self.assertEqual(log.read_text(), "start\n", "a poll does not start a second copy")
        self.git("rm", "-q", "slow", cwd=wt)
        self.git("commit", "-q", "-m", "fast head", cwd=wt)
        hb = self.git("rev-parse", "HEAD", cwd=wt)
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", hb, "--gates", "verify", "--wait", "10")
        self.assertEqual(r["state"], "pass", "one JSON answer, no traceback")
        self.assertEqual(procs_running(b"sleep\x0031\x00", self.tmp.name), [], "the slow head's command, under timeout, was stopped")

    def test_a_finished_checks_background_leftovers_are_stopped(self):
        self.project({"gates": [{"kind": "local", "name": "verify", "run": "(sleep 29; echo late >> ../late) & true"}]})
        self.addCleanup(lambda: [os.kill(p, 9) for p in procs_running(b"sleep\x0029\x00", self.tmp.name)])
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        ha = self.commit_in(wt, "f", "1", "first")
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--head", ha, "--gates", "verify", "--wait", "10")["state"], "pass")
        hb = self.commit_in(wt, "f", "2", "second")
        self.cli("gate", "--run", "r", "--lane", "a", "--head", hb, "--gates", "verify", "--wait", "10")
        gates = Path(self.prof["state"]) / "r" / "lanes" / "a" / "gates"
        sid = json.loads((gates / f"verify-{hb[:12]}.pid").read_text())["pid"]
        self.cli("gate", "--run", "r", "--lane", "a", "--head", self.commit_in(wt, "f", "3", "third"), "--gates", "verify", "--wait", "10")
        # The first two heads' background sleeps were stopped when the next head started.
        self.assertEqual(len(procs_running(b"sleep\x0029\x00", self.tmp.name)), 1, "only the newest head's leftover still runs")
        self.assertIsNotNone(sid)

    def test_a_check_whose_leader_died_is_stopped_before_it_runs_again(self):
        self.project({"gates": [{"kind": "local", "name": "verify", "run": "echo start >> ../log; sleep 33"}]})
        self.addCleanup(lambda: [os.kill(p, 9) for p in procs_running(b"sleep\x0033\x00", self.tmp.name)])
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        h = self.commit_in(wt, "f", "x", "head")
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--head", h, "--gates", "verify", "--wait", "0")["state"], "pending")
        time.sleep(0.5)
        pid_f = Path(self.prof["state"]) / "r" / "lanes" / "a" / "gates" / f"verify-{h[:12]}.pid"
        os.kill(json.loads(pid_f.read_text())["pid"], 9)  # only the leader dies, without a result
        time.sleep(0.3)
        self.assertEqual(self.cli("gate", "--run", "r", "--lane", "a", "--head", h, "--gates", "verify", "--wait", "0")["state"], "pending")
        time.sleep(0.5)
        self.assertEqual(len(procs_running(b"sleep\x0033\x00", self.tmp.name)), 1, "the first copy's command was stopped")

    def test_local_gates_of_a_lane_run_one_at_a_time(self):
        self.project({"gates": [{"kind": "local", "name": "unit", "run": "echo built > out.tmp; sleep 1; cat out.tmp"},
                                {"kind": "local", "name": "unit-e2e", "run": "echo e2e >> ../e2e-runs"}]})
        wt = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        h = self.commit_in(wt, "f", "x", "head")
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", h, "--gates", "unit,unit-e2e", "--wait", "0")
        self.assertEqual([g["state"] for g in r["gates"]], ["pending", "pending"])
        self.assertEqual(r["gates"][1]["queued"], "unit-e2e", "the second waits for the first: they share the worktree")
        self.assertFalse((Path(self.prof["worktrees"]) / "e2e-runs").exists())
        r = self.cli("gate", "--run", "r", "--lane", "a", "--head", h, "--gates", "unit,unit-e2e", "--wait", "15")
        self.assertEqual(r["state"], "pass", r)
        self.assertEqual((Path(self.prof["worktrees"]) / "e2e-runs").read_text(), "e2e\n")

    def test_local_merge_guards(self):
        self.project({"integrate": "local"})
        a = self.cli("worktree", "--run", "r", "--lane", "a")["worktree"]
        ha = self.git("rev-parse", "HEAD", cwd=a)
        r = self.cli("local-merge", "--run", "r", "--lane", "a", "--head", ha)
        self.assertEqual(r["status"], "merge_blocked", "main is checked out in the primary checkout")
        run = Path(self.prof["state"]) / "r"
        (run / "plan.json").write_text(json.dumps({"base": "lanes/r"}))
        self.cli("ensure-base", "--run", "r")
        m = self.cli("local-merge", "--run", "r", "--lane", "a", "--head", ha)
        self.assertEqual((m["status"], m["noop"]), ("merged", True))
        self.assertEqual(self.cli("state", "--run", "r", "--lane", "a")["status"], "merged", "a no-op merge is recorded too")

    def test_owner_approve_needs_the_pr(self):
        self.project({"gates": [{"kind": "owner-approval", "name": "owner"}]})
        r = subprocess.run([sys.executable, str(SCRIPT), "owner-approve", "--run", "r", "--lane", "a", "--head", "d" * 40],
                           capture_output=True, text=True, env=self.env)
        self.assertIn("--pr is required", r.stderr)


if __name__ == "__main__":
    unittest.main()
