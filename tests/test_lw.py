import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "cli" / "lw.py"

PROFILE = {
    "repo": "acme/widgets",
    "root": "/nonexistent",
    "base": "main",
    "branch": "wf/{slug}",
    "requiredChecks": ["test"],
    "helpers": {
        "lookup": {"describe": "one exact fact"},
        "researcher": {"describe": "one batched investigation", "perLane": 1},
        "scout": {"describe": "locate code", "role": "scout"},
        "runner": {"describe": "run scoped commands", "role": "runner"},
    },
}


class LwTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / "state"
        self.state.mkdir()
        self.write_profile(PROFILE)
        self.env = dict(os.environ, LW_STATE=str(self.state), LW_POLL="0.05")

    def tearDown(self):
        self.tmp.cleanup()

    def write_profile(self, prof):
        (self.state / "profile.json").write_text(json.dumps(prof))

    def run_cli(self, *args, stdin=None, check=True, cwd=None):
        r = subprocess.run([sys.executable, str(SCRIPT), *args], input=stdin, text=True,
                           capture_output=True, env=self.env, cwd=cwd)
        if check and r.returncode:
            self.fail(f"{args}: {r.stderr or r.stdout}")
        return json.loads(r.stdout) if r.stdout.strip() else None

    # ---- mailboxes --------------------------------------------------------

    def test_box_cursor_consumes_in_order(self):
        self.run_cli("send", "--run", "r", "--lane", "a", "--box", "orch", "--kind", "ready",
                     "--data", '{"pr": 7}', "--set", "stage=review", "--set", "pr=7")
        self.run_cli("send", "--run", "r", "--lane", "a", "--box", "orch", "--kind", "blocked")
        got = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "orch")
        self.assertEqual([m["kind"] for m in got["messages"]], ["ready", "blocked"])
        self.assertEqual(got["messages"][0]["data"], {"pr": 7})
        again = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "orch", "--wait", "0.2")
        self.assertTrue(again["timeout"])
        st = self.run_cli("state", "--run", "r", "--lane", "a")
        self.assertEqual((st["stage"], st["pr"]), ("review", 7))

    def test_recv_wakes_on_send(self):
        def later():
            time.sleep(0.3)
            self.run_cli("send", "--run", "r", "--lane", "a", "--box", "impl", "--kind", "review")
        t = threading.Thread(target=later)
        t.start()
        got = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "impl", "--wait", "5")
        t.join()
        self.assertEqual(got["messages"][0]["kind"], "review")

    def test_peek_does_not_consume(self):
        self.run_cli("send", "--run", "r", "--lane", "a", "--box", "review", "--kind", "ready")
        p = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "review", "--peek")
        self.assertEqual(p["messages"][0]["kind"], "ready")
        c = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "review")
        self.assertEqual(c["messages"][0]["kind"], "ready")
        self.assertTrue(self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "review", "--wait", "0")["timeout"])

    def test_drain_skips_stale_messages(self):
        self.run_cli("send", "--run", "r", "--lane", "a", "--box", "review", "--kind", "no_change")
        self.run_cli("send", "--run", "r", "--lane", "a", "--box", "review", "--kind", "ready")
        self.assertEqual(self.run_cli("drain", "--run", "r", "--lane", "a", "--box", "review", "--kinds", "no_change,blocked")["drained"], 1)
        got = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "review", "--peek")
        self.assertEqual([m["kind"] for m in got["messages"]], ["ready"])
        self.assertEqual(self.run_cli("drain", "--run", "r", "--lane", "a", "--box", "review")["drained"], 1)
        self.assertTrue(self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "review", "--peek", "--wait", "0")["timeout"])

    def test_stop_releases_waiters(self):
        self.run_cli("stop", "--run", "r")
        self.assertTrue(self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "impl", "--wait", "5")["stop"])

    # ---- brokers ----------------------------------------------------------

    def test_ask_needs_live_broker_then_round_trips(self):
        r = self.run_cli("ask", "--run", "r", "--from", "a/impl", "--type", "lookup", "--question", "q")
        self.assertIn("helper broker not running", r["error"])
        self.assertTrue(self.run_cli("take", "--run", "r", "--wait", "0")["timeout"])
        ask = self.run_cli("ask", "--run", "r", "--from", "a/impl", "--type", "lookup",
                           "--question", "-", "--nowait", stdin="where is X?")
        take = self.run_cli("take", "--run", "r", "--wait", "1")
        self.assertEqual(take["events"][0]["question"], "where is X?")
        self.run_cli("answer", "--run", "r", "--id", ask["id"], stdin="X.go:12")
        got = self.run_cli("answer-wait", "--run", "r", "--id", ask["id"], "--wait", "1")
        self.assertEqual(got["answer"], "X.go:12")

    def test_helper_types_come_from_the_profile(self):
        self.run_cli("take", "--run", "r", "--wait", "0")
        r = subprocess.run([sys.executable, str(SCRIPT), "ask", "--run", "r", "--from", "a/impl", "--type", "java-lookup",
                            "--question", "x"], capture_output=True, text=True, env=self.env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("lookup, researcher, runner, scout, merge", r.stderr)

    def test_brokers_take_only_their_types(self):
        self.run_cli("take", "--run", "r", "--broker", "helper", "--wait", "0")
        r = self.run_cli("ask", "--run", "r", "--from", "a/review", "--type", "merge", "--question", "{}", "--nowait")
        self.assertIn("merge broker not running", r["error"])
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        m = self.run_cli("ask", "--run", "r", "--from", "a/review", "--type", "merge", "--question", '{"pr": 5}', "--nowait")
        h = self.run_cli("ask", "--run", "r", "--from", "a/impl", "--type", "runner", "--question", "npm test", "--nowait")
        got = self.run_cli("take", "--run", "r", "--broker", "helper", "--wait", "0")
        self.assertEqual([e["id"] for e in got["events"]], [h["id"]])
        got = self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        self.assertEqual([e["id"] for e in got["events"]], [m["id"]])
        self.assertEqual(self.run_cli("answer-wait", "--run", "r", "--id", m["id"], "--wait", "0")["pending"], True)

    def test_taken_request_counts_as_live_broker(self):
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        m = self.run_cli("ask", "--run", "r", "--from", "a/review", "--type", "merge", "--question", "{}", "--nowait")
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        alive = self.state / "r" / "broker-merge.alive"
        os.utime(alive, (time.time() - 3 * 3600, time.time() - 3 * 3600))
        self.assertTrue(self.run_cli("answer-wait", "--run", "r", "--id", m["id"], "--wait", "0")["pending"])
        r = self.run_cli("ask", "--run", "r", "--from", "b/review", "--type", "merge", "--question", "{}", "--nowait")
        self.assertIn("merge broker not running", r["error"])
        self.run_cli("pause", "--secs", "0", "--run", "r", "--broker", "merge")
        r = self.run_cli("ask", "--run", "r", "--from", "b/review", "--type", "merge", "--question", "{}", "--nowait")
        self.assertTrue(r["pending"])

    def test_relaunched_broker_requeues_unanswered_requests(self):
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        m1 = self.run_cli("ask", "--run", "r", "--from", "a/review", "--type", "merge", "--question", "{}", "--nowait")
        m2 = self.run_cli("ask", "--run", "r", "--from", "b/review", "--type", "merge", "--question", "{}", "--nowait")
        self.assertEqual(len(self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")["events"]), 2)
        self.run_cli("answer", "--run", "r", "--id", m1["id"], "--text", "{}")
        got = self.run_cli("take", "--run", "r", "--broker", "merge", "--requeue", "--wait", "0")
        self.assertEqual(([e["id"] for e in got["events"]], got["requeued"]), ([m2["id"]], 1))

    def test_unacked_delivery_is_served_again(self):
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        m1 = self.run_cli("ask", "--run", "r", "--from", "a/review", "--type", "merge", "--question", "{}", "--nowait")
        m2 = self.run_cli("ask", "--run", "r", "--from", "b/review", "--type", "merge", "--question", "{}", "--nowait")
        self.assertEqual(len(self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")["events"]), 2)
        # The poller agent lost m2: the workflow acknowledges only m1, so the next take re-serves m2.
        got = self.run_cli("take", "--run", "r", "--broker", "merge", "--ack", m1["id"], "--wait", "0")
        self.assertEqual(([e["id"] for e in got["events"]], got["requeued"]), ([m2["id"]], 1))
        # Acknowledged in full: nothing comes back.
        got = self.run_cli("take", "--run", "r", "--broker", "merge", "--ack", m2["id"], "--wait", "0")
        self.assertEqual(got["events"], [])
        # An answered request is never re-served, acknowledged or not.
        m3 = self.run_cli("ask", "--run", "r", "--from", "c/review", "--type", "merge", "--question", "{}", "--nowait")
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        self.run_cli("answer", "--run", "r", "--id", m3["id"], "--text", "{}")
        self.assertEqual(self.run_cli("take", "--run", "r", "--broker", "merge", "--ack", "-", "--wait", "0")["events"], [])

    def test_requeue_ids_serves_an_unanswered_request_again(self):
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        m1 = self.run_cli("ask", "--run", "r", "--from", "a/review", "--type", "merge", "--question", "{}", "--nowait")
        m2 = self.run_cli("ask", "--run", "r", "--from", "b/review", "--type", "merge", "--question", "{}", "--nowait")
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        # Both were received (acked), but no answer could be written for m1; m2 was answered.
        self.run_cli("answer", "--run", "r", "--id", m2["id"], "--text", "{}")
        got = self.run_cli("take", "--run", "r", "--broker", "merge", "--ack", f"{m1['id']},{m2['id']}",
                           "--requeue-ids", f"{m1['id']},{m2['id']}", "--wait", "0")
        self.assertEqual(([e["id"] for e in got["events"]], got["requeued"]), ([m1["id"]], 1), "an answered request is never re-served")

    def test_requeue_skips_ended_lanes_and_old_requests(self):
        self.run_cli("take", "--run", "r", "--broker", "helper", "--wait", "0")
        old = self.run_cli("ask", "--run", "r", "--from", "a/impl", "--type", "runner", "--question", "x", "--nowait")
        ended = self.run_cli("ask", "--run", "r", "--from", "b/impl", "--type", "runner", "--question", "x", "--nowait")
        live = self.run_cli("ask", "--run", "r", "--from", "c/impl", "--type", "runner", "--question", "x", "--nowait")
        self.run_cli("take", "--run", "r", "--broker", "helper", "--wait", "0")
        p = self.state / "r" / "requests" / "taken" / f"{old['id']}.json"
        req = json.loads(p.read_text()); req["ts"] -= 5 * 3600; p.write_text(json.dumps(req))
        self.run_cli("state", "--run", "r", "--lane", "b", "--set", "status=failed")
        got = self.run_cli("take", "--run", "r", "--broker", "helper", "--requeue", "--wait", "0")
        self.assertEqual([e["id"] for e in got["events"]], [live["id"]])
        for rid in (old["id"], ended["id"]):
            self.assertIn("dropped", self.run_cli("answer-wait", "--run", "r", "--id", rid, "--wait", "0")["answer"])

    def test_dropped_merge_orphan_answers_retry(self):
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        m = self.run_cli("ask", "--run", "r", "--from", "a/review", "--type", "merge", "--question", "{}", "--nowait")
        self.run_cli("take", "--run", "r", "--broker", "merge", "--wait", "0")
        p = self.state / "r" / "requests" / "taken" / f"{m['id']}.json"
        req = json.loads(p.read_text()); req["ts"] -= 5 * 3600; p.write_text(json.dumps(req))
        self.run_cli("take", "--run", "r", "--broker", "merge", "--requeue", "--wait", "0")
        ans = json.loads(self.run_cli("answer-wait", "--run", "r", "--id", m["id"], "--wait", "0")["answer"])
        self.assertEqual(ans["status"], "retry")

    def test_answer_wait_reports_stop(self):
        self.run_cli("take", "--run", "r", "--wait", "0")
        h = self.run_cli("ask", "--run", "r", "--from", "a/impl", "--type", "runner", "--question", "x", "--nowait")
        self.run_cli("stop", "--run", "r")
        self.assertTrue(self.run_cli("answer-wait", "--run", "r", "--id", h["id"], "--wait", "1")["stop"])

    # ---- tracks, barrier, lock ------------------------------------------------

    def test_markers_are_per_epoch(self):
        for t in ("A", "B"):
            self.run_cli("finish-track", "--run", "r", "--track", t, "--epoch", "1")
            self.run_cli("barrier", "--run", "r", "--wave", "0", "--track", t, "--tracks", "A,B", "--epoch", "1", "--wait", "0")
        self.assertTrue(self.run_cli("take", "--run", "r", "--tracks", "A,B", "--epoch", "1", "--wait", "0")["stop"])
        self.assertFalse(self.run_cli("take", "--run", "r", "--tracks", "A,B", "--epoch", "2", "--wait", "0")["stop"])
        r = self.run_cli("barrier", "--run", "r", "--wave", "0", "--track", "A", "--tracks", "A,B", "--epoch", "2", "--wait", "0")
        self.assertEqual(r["waiting_for"], ["B"])

    def test_take_stops_when_all_tracks_finished(self):
        self.run_cli("finish-track", "--run", "r", "--track", "A")
        self.assertFalse(self.run_cli("take", "--run", "r", "--tracks", "A,B", "--wait", "0")["stop"])
        self.run_cli("finish-track", "--run", "r", "--track", "B")
        self.assertTrue(self.run_cli("take", "--run", "r", "--tracks", "A,B", "--wait", "1")["stop"])

    def test_lock_is_exclusive_and_reentrant(self):
        self.assertTrue(self.run_cli("lock", "acquire", "--run", "r", "--owner", "a")["acquired"])
        self.assertTrue(self.run_cli("lock", "acquire", "--run", "r", "--owner", "a")["acquired"])
        self.assertFalse(self.run_cli("lock", "acquire", "--run", "r", "--owner", "b", "--wait", "0.2")["acquired"])
        self.assertFalse(self.run_cli("lock", "release", "--run", "r", "--owner", "b")["released"])
        self.assertTrue(self.run_cli("lock", "release", "--run", "r", "--owner", "a")["released"])
        self.assertTrue(self.run_cli("lock", "acquire", "--run", "r", "--owner", "b", "--wait", "0")["acquired"])

    def test_stale_lock_is_stolen(self):
        self.run_cli("lock", "acquire", "--run", "r", "--owner", "a")
        r = self.run_cli("lock", "acquire", "--run", "r", "--owner", "b", "--stale-min", "0", "--wait", "0")
        self.assertEqual((r["acquired"], r["stole_from"]), (True, "a"))

    def test_barrier_passes_when_every_track_arrives(self):
        self.run_cli("state", "--run", "r", "--lane", "x", "--set", "status=merged", "--set", "pr=5")
        r = self.run_cli("barrier", "--run", "r", "--wave", "1", "--track", "A", "--tracks", "A,B", "--wait", "0")
        self.assertEqual(r["waiting_for"], ["B"])
        r = self.run_cli("barrier", "--run", "r", "--wave", "1", "--track", "B", "--tracks", "A,B", "--wait", "0")
        self.assertTrue(r["passed"])
        self.assertEqual(r["lines"], ["x|merged||5|"])

    # ---- validation and safety ------------------------------------------------

    def test_validate_plan(self):
        plan = {"tracks": ["A", "B"], "waves": [
            {"lanes": [{"slug": "a", "track": "A", "issues": [1], "hot": ["h"]},
                       {"slug": "b", "track": "B", "issues": [2], "deps": ["a"], "hot": ["h"]}]},
            {"lanes": [{"slug": "c", "track": "B", "tasks": ["add a retry to the uploader"], "deps": ["a", "zz"]}]}]}
        p = Path(self.tmp.name) / "plan.json"
        p.write_text(json.dumps(plan))
        r = self.run_cli("validate", str(p), check=False)
        self.assertFalse(r["ok"])
        self.assertEqual(sorted(r["errors"]), sorted([
            "b: same-wave dep a is on another track (A)",
            "wave 0: hot group h spans tracks A and B",
            "c: unknown dep zz"]))
        lane = plan["waves"][0]["lanes"][0]
        for bad, msg in ((dict(issues=[]), "a: no issues and no tasks"),
                         (dict(issues=["1"]), "a: issues must be a list of issue numbers"),
                         (dict(tasks=[""]), "a: tasks must be a list of task descriptions"),
                         (dict(implModel=""), "a: implModel must be a model name or alias"),
                         (dict(implEffort="huge"), "a: implEffort must be low, medium, high, xhigh or max"),
                         (dict(branch="bad branch"), "a: bad branch 'bad branch'")):
            p.write_text(json.dumps(dict(plan, waves=[{"lanes": [dict(lane, **bad)]}])))
            self.assertIn(msg, self.run_cli("validate", str(p), check=False)["errors"])
        p.write_text(json.dumps(dict(plan, waves=[{"lanes": [dict(lane, slug="Bad Slug")]}])))
        self.assertTrue(any("bad slug" in e for e in self.run_cli("validate", str(p), check=False)["errors"]))

    def test_validate_applies_the_profile_branch_pattern(self):
        self.write_profile(dict(PROFILE, branch="feature/{slug}", branchPattern=r"(feature|fix)/\d+-[a-z0-9-]+"))
        plan = {"tracks": ["A"], "waves": [{"lanes": [
            {"slug": "12-ok", "track": "A", "issues": [12]},
            {"slug": "nope", "track": "A", "issues": [13]},
            {"slug": "x", "track": "A", "issues": [14], "branch": "fix/14-x"}]}]}
        p = Path(self.tmp.name) / "plan.json"
        p.write_text(json.dumps(plan))
        errs = self.run_cli("validate", str(p), check=False)["errors"]
        self.assertEqual([e.split(":")[0] for e in errs], ["nope"])

    def test_names_reaching_paths_are_validated(self):
        for args in (["answer", "--run", "r", "--id", "../x", "--text", "y"],
                     ["lock", "acquire", "--run", "r", "--name", "../m", "--owner", "a", "--wait", "0"],
                     ["barrier", "--run", "r", "--wave", "../0", "--track", "A", "--tracks", "A", "--wait", "0"],
                     ["state", "--run", "r", "--lane", "A b"],
                     ["state", "--run", "../x", "--lane", "a"],
                     ["ask", "--run", "r", "--from", "a;b/impl", "--type", "runner", "--question", "x"]):
            r = subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=self.env)
            self.assertNotEqual(r.returncode, 0, args)

    def test_state_dir_is_required(self):
        env = dict(self.env)
        env.pop("LW_STATE")
        r = subprocess.run([sys.executable, str(SCRIPT), "status", "--run", "r"], capture_output=True, text=True, env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--state", r.stderr)

    # ---- profile and worktrees ------------------------------------------------

    def git(self, *args, cwd=None):
        subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True,
                       env=dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t"))

    def make_project(self):
        """A bare origin with one commit on main, and a primary checkout cloned from it."""
        base = Path(self.tmp.name)
        origin = base / "origin.git"
        self.git("init", "-q", "--bare", "-b", "main", str(origin))
        proj = base / "proj"
        self.git("clone", "-q", str(origin), str(proj))
        (proj / "README.md").write_text("x\n")
        self.git("add", "README.md", cwd=proj)
        self.git("commit", "-q", "-m", "init", cwd=proj)
        self.git("push", "-q", "origin", "HEAD:main", cwd=proj)
        (proj / ".lanewright" / "prompts").mkdir(parents=True)
        (proj / ".lanewright" / "prompts" / "checks.md").write_text("Run `make test-one`.\n")
        return proj

    def test_profile_resolves_files_paths_and_defaults(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "text": {"checks": "@prompts/checks.md"}, "paths": {"ref": "../ref"},
            "helpers": {"runner": {"describe": "run things", "role": "runner"}}}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        self.assertEqual(prof["root"], str(proj.resolve()))
        self.assertEqual(prof["worktrees"], f"{proj.resolve()}-worktrees")
        self.assertEqual(prof["state"], f"{proj.resolve()}-worktrees/.lanewright")
        self.assertEqual((prof["base"], prof["branch"]), ("main", "wf/{slug}"))
        self.assertEqual(prof["text"]["checks"], "Run `make test-one`.")
        self.assertEqual(prof["cli"], str(SCRIPT))
        self.assertEqual(prof["paths"]["ref"], str(proj.resolve().parent / "ref"))
        self.assertEqual(json.loads((Path(prof["state"]) / "profile.json").read_text())["repo"], "acme/widgets")

    def test_profile_reports_errors(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "not a repo", "branch": "wf/x", "helpers": {"merge": {"describe": "x"}, "scout": {}}}))
        r = self.run_cli("profile", cwd=proj, check=False)
        self.assertFalse(r["ok"])
        self.assertEqual(r["errors"], ["repo must be owner/name of the GitHub repository", "branch must contain {slug}",
                                       "bad helper name 'merge'", "helper scout: needs a describe line"])

    def test_worktree_uses_base_branch_template_and_setup(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "branch": "lw/{slug}", "worktreeSetup": "echo ready > .setup-ran"}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        self.env["LW_STATE"] = prof["state"]
        wt = self.run_cli("worktree", "--run", "r", "--lane", "a")
        path = Path(wt["worktree"])
        self.assertEqual((path, wt["branch"], wt["created"]), (Path(prof["worktrees"]) / "wf-a", "lw/a", True))
        self.assertEqual((wt["behind_base"], wt["ahead_of_base"]), (0, 0))
        self.assertTrue(wt["setup"]["ok"])
        self.assertEqual((path / ".setup-ran").read_text(), "ready\n")
        st = self.run_cli("state", "--run", "r", "--lane", "a")
        self.assertEqual((st["branch"], st["stage"]), ("lw/a", "impl"))
        again = self.run_cli("worktree", "--run", "r", "--lane", "a")
        self.assertEqual((again["created"], "setup" in again), (False, False))
        self.git("push", "-q", "origin", "lw/a", cwd=path)
        rv = self.run_cli("worktree", "--run", "r", "--lane", "a", "--review")
        self.assertEqual(Path(rv["worktree"]).name, "review-a")
        self.assertTrue(rv["setup"]["ok"], "the review worktree is set up too: the reviewer runs checks there")
        self.assertTrue((Path(rv["worktree"]) / ".setup-ran").exists())
        self.assertNotIn("setup", self.run_cli("worktree", "--run", "r", "--lane", "a", "--review"))
        self.run_cli("stop", "--run", "r")
        self.assertTrue(self.run_cli("state", "--run", "r", "--lane", "a")["stop"])
        r = subprocess.run([sys.executable, str(SCRIPT), "stopcheck", str(path)], capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 3)
        self.assertIn("### STOP", r.stdout)
        self.run_cli("worktree", "--run", "r", "--lane", "a", "--remove")
        self.assertFalse(path.exists())

    def test_drain_refuses_a_lane_that_has_not_started(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets"}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        self.env["LW_STATE"] = prof["state"]
        self.run_cli("worktree", "--run", "r", "--lane", "a")
        self.run_cli("stop", "--run", "r", "--drain")
        self.assertFalse(self.run_cli("worktree", "--run", "r", "--lane", "a").get("stop"))
        self.assertTrue(self.run_cli("worktree", "--run", "r", "--lane", "b")["drain"])

    def test_example_profiles_resolve(self):
        examples = SCRIPT.parents[1] / "examples"
        for prof_file in sorted(examples.glob("*/profile.json")):
            proj = Path(self.tmp.name) / prof_file.parent.name
            shutil.copytree(prof_file.parent, proj / ".lanewright")
            root = json.loads(prof_file.read_text()).get("root", ".")
            self.git("init", "-q", str(proj / root))
            prof = self.run_cli("profile", cwd=proj)
            self.assertEqual(prof["root"], str((proj / root).resolve()), prof_file)
            for k, v in prof["text"].items():
                if isinstance(v, str):
                    self.assertFalse(v.startswith("@"), f"{prof_file}: text.{k} was not inlined")

    # ---- review fixes ----------------------------------------------------------

    def test_send_once_skips_a_duplicate(self):
        self.run_cli("send", "--run", "r", "--lane", "a", "--box", "impl", "--kind", "review")
        self.run_cli("send", "--run", "r", "--lane", "a", "--box", "impl", "--kind", "final", "--data", '{"reason": "unresolved"}')
        r = self.run_cli("send", "--run", "r", "--lane", "a", "--box", "impl", "--kind", "final", "--once",
                         "--data", '{"reason": "unresolved"}', "--set", "status=unresolved")
        self.assertTrue(r["skipped"])
        self.assertEqual(self.run_cli("state", "--run", "r", "--lane", "a")["status"], "unresolved", "--set still applies")
        got = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "impl")
        self.assertEqual([m["kind"] for m in got["messages"]], ["review", "final"])
        r = self.run_cli("send", "--run", "r", "--lane", "a", "--box", "impl", "--kind", "ci", "--once")
        self.assertEqual(r["seq"], 3, "another kind goes through")

    def test_history_drain_lets_a_retried_lane_receive_its_final(self):
        send = lambda *x: self.run_cli("send", "--run", "r", "--lane", "a", "--box", "impl", "--kind", "final", *x)
        send("--data", '{"reason": "unresolved"}')
        self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "impl")
        # A plain drain leaves the read final, which --once takes for a duplicate.
        self.assertEqual(self.run_cli("drain", "--run", "r", "--lane", "a", "--box", "impl", "--kinds", "final")["drained"], 0)
        self.assertTrue(send("--once", "--data", '{"reason": "failed"}')["skipped"])
        self.assertEqual(self.run_cli("drain", "--run", "r", "--lane", "a", "--box", "impl", "--kinds", "final", "--history")["drained"], 1)
        self.assertEqual(send("--once", "--data", '{"reason": "failed"}')["seq"], 2)
        got = self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "impl")
        self.assertEqual([m["data"]["reason"] for m in got["messages"]], ["failed"])

    def test_resume_clears_stop_and_drain(self):
        self.run_cli("stop", "--run", "r", "--drain")
        self.run_cli("stop", "--run", "r")
        self.assertEqual(sorted(self.run_cli("resume", "--run", "r")["cleared"]), ["DRAIN", "STOP"])
        self.assertTrue(self.run_cli("recv", "--run", "r", "--lane", "a", "--box", "impl", "--wait", "0")["timeout"])

    def test_validate_refuses_wave_cycles_and_self_deps(self):
        plan = {"tracks": ["A"], "waves": [{"lanes": [
            {"slug": "a", "track": "A", "issues": [1], "deps": ["b"]},
            {"slug": "b", "track": "A", "issues": [2], "deps": ["a"]},
            {"slug": "c", "track": "A", "issues": [3], "deps": ["c"]}]}]}
        p = Path(self.tmp.name) / "plan.json"
        p.write_text(json.dumps(plan))
        errs = self.run_cli("validate", str(p), check=False)["errors"]
        self.assertIn("c: depends on itself", errs)
        self.assertTrue(any(e.startswith("dependency cycle: a -> b -> a") or e.startswith("dependency cycle: b -> a -> b") for e in errs), errs)

    def test_worktree_setup_runs_past_one_call_and_reruns_after_failure(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "worktreeSetup": "echo run >> ../runs; echo progress >&2; sleep 1.5; test -f ../ok"}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        root = Path(prof["worktrees"])
        self.env.update(LW_STATE=prof["state"], LW_SETUP_TIMEOUT="0.3")
        wt = self.run_cli("worktree", "--run", "r", "--lane", "a")
        # Output on stderr only, cut off by the wait: reported as still running, no crash.
        self.assertEqual((wt["setup"]["ok"], wt["setup"]["pending"]), (False, True))
        self.assertIn("progress", wt["setup"]["tail"])
        st = self.run_cli("state", "--run", "r", "--lane", "a")
        self.assertEqual((st["stage"], st["setup_ok"]), ("impl", False), "recorded before the setup ends")
        self.env["LW_SETUP_TIMEOUT"] = "10"
        again = self.run_cli("worktree", "--run", "r", "--lane", "a")
        self.assertEqual((again["setup"]["ok"], "pending" in again["setup"]), (False, False), "waits for the running setup")
        self.assertEqual((root / "runs").read_text(), "run\n", "and does not start a second one")
        (root / "ok").write_text("")
        again = self.run_cli("worktree", "--run", "r", "--lane", "a")
        self.assertEqual((again["created"], again["setup"]["ok"]), (False, True), "a failed setup reruns")
        self.assertEqual((root / "runs").read_text(), "run\nrun\n")
        self.assertNotIn("setup", self.run_cli("worktree", "--run", "r", "--lane", "a"), "a good setup does not")

    def test_review_worktree_is_not_reset_under_a_running_setup(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "worktreeSetup": "echo run >> ../runs; touch generated.txt; sleep 1.5"}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        self.env.update(LW_STATE=prof["state"], LW_SETUP_TIMEOUT="10")
        wt = self.run_cli("worktree", "--run", "r", "--lane", "a")
        self.git("push", "-q", "origin", "wf/a", cwd=Path(wt["worktree"]))
        self.env["LW_SETUP_TIMEOUT"] = "0.3"
        rv = self.run_cli("worktree", "--run", "r", "--lane", "a", "--review")
        self.assertTrue(rv["setup"]["pending"])
        gen = Path(rv["worktree"]) / "generated.txt"
        self.assertTrue(gen.exists())
        again = self.run_cli("worktree", "--run", "r", "--lane", "a", "--review")
        self.assertTrue(again["setup"]["pending"])
        self.assertTrue(gen.exists(), "no reset or clean while the setup runs")
        self.env["LW_SETUP_TIMEOUT"] = "10"
        done = self.run_cli("worktree", "--run", "r", "--lane", "a", "--review")
        self.assertNotIn("setup", done, "the waited-for setup is recorded, not run again")
        self.assertEqual((Path(prof["worktrees"]) / "runs").read_text(), "run\nrun\n", "one setup per worktree")

    def test_a_reused_setup_pid_is_not_taken_for_the_setup(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "worktreeSetup": "echo run >> ../runs"}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        self.env.update(LW_STATE=prof["state"], LW_SETUP_TIMEOUT="5")
        self.run_cli("worktree", "--run", "r", "--lane", "a")
        lane = Path(prof["state"]) / "r" / "lanes" / "a"
        other = subprocess.Popen(["sleep", "30"], start_new_session=True)
        self.addCleanup(lambda: (other.kill(), other.wait()))
        # The setup died with the container; its pid now belongs to another group leader.
        (lane / "setup-impl.rc").unlink()
        (lane / "setup-impl.pid").write_text(json.dumps({"pid": other.pid, "started": "Mon Jan  1 00:00:00 2001"}))
        self.run_cli("state", "--run", "r", "--lane", "a", "--set", "setup_ok=false")
        again = self.run_cli("worktree", "--run", "r", "--lane", "a")
        self.assertTrue(again["setup"]["ok"], again)
        self.assertEqual((Path(prof["worktrees"]) / "runs").read_text(), "run\nrun\n")

    def test_a_running_setup_is_seen_without_ps(self):
        fake = Path(self.tmp.name) / "bin"
        fake.mkdir()
        for d in os.environ["PATH"].split(os.pathsep):
            for f in Path(d).glob("*") if Path(d).is_dir() else []:
                if f.name != "ps" and not (fake / f.name).exists():
                    (fake / f.name).symlink_to(f)
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "worktreeSetup": "echo run >> ../runs; sleep 1.5"}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        self.env.update(LW_STATE=prof["state"], LW_SETUP_TIMEOUT="0.3", PATH=str(fake))
        self.assertTrue(self.run_cli("worktree", "--run", "r", "--lane", "a")["setup"]["pending"])
        self.env["LW_SETUP_TIMEOUT"] = "10"
        self.assertTrue(self.run_cli("worktree", "--run", "r", "--lane", "a")["setup"]["ok"])
        self.assertEqual((Path(prof["worktrees"]) / "runs").read_text(), "run\n", "waited for, not started twice")

    def test_agents_lists_slim_types_and_installs_them(self):
        r = subprocess.run([sys.executable, str(SCRIPT), "agents"], capture_output=True, text=True, env={k: v for k, v in self.env.items() if k != "LW_STATE"})
        rows = {x["name"]: x for x in json.loads(r.stdout)["agents"]}
        self.assertEqual(set(rows), {"lw-" + x for x in ("brief", "coord", "deliver", "impl", "merge", "review", "runner", "scout")})
        self.assertEqual(rows["lw-coord"]["tools"], "Bash", "a coordination step gets Bash only")
        for name in ("lw-coord", "lw-deliver", "lw-merge", "lw-runner", "lw-scout", "lw-brief"):
            self.assertNotIn(rows[name]["model"], (None, "inherit"), name + " runs on a cheap model by default")
            self.assertTrue(rows[name]["maxTurns"], name + " has a turn cap")
        for name in ("lw-impl", "lw-review"):
            self.assertEqual(rows[name]["model"], "inherit")
        for x in rows.values():
            self.assertNotIn("Agent", x["tools"].split(", "), "no agent spawns agents")
            self.assertFalse(any(t.startswith("mcp__") for t in x["tools"].split(", ")), "no MCP tools")
        dest = Path(self.tmp.name) / "agents"
        got = self.run_cli("agents", "--install", "--dir", str(dest))
        self.assertEqual(len(got["installed"]), 8)
        self.assertEqual((dest / "lw-coord.md").read_text(), (SCRIPT.parents[1] / "agents" / "lw-coord.md").read_text())
        self.assertEqual(len(self.run_cli("agents", "--install", "--dir", str(dest))["unchanged"]), 8)
        # A copy edited in the project (say a higher turn cap) is kept unless --force.
        (dest / "lw-coord.md").write_text("edited\n")
        got = self.run_cli("agents", "--install", "--dir", str(dest))
        self.assertEqual((got["kept"], (dest / "lw-coord.md").read_text()), (["lw-coord"], "edited\n"))
        self.assertIn("--force", got["note"])
        self.assertEqual(self.run_cli("agents", "--install", "--dir", str(dest), "--force")["updated"], ["lw-coord"])
        # A copy an older lanewright installed, never edited since, is updated without --force.
        rec = json.loads((dest / ".lanewright-agents.json").read_text())
        (dest / "lw-merge.md").write_text("old shipped\n")
        rec["lw-merge.md"] = __import__("hashlib").sha256(b"old shipped\n").hexdigest()
        (dest / ".lanewright-agents.json").write_text(json.dumps(rec))
        self.assertEqual(self.run_cli("agents", "--install", "--dir", str(dest))["updated"], ["lw-merge"])

    def test_profile_checks_helper_roles_and_agent_types(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "helpers": {"x": {"describe": "d", "role": "impl"}}, "agentTypes": {"coord": 5, "nope": "t"}}))
        errs = self.run_cli("profile", cwd=proj, check=False)["errors"]
        self.assertTrue(any(e.startswith("agentTypes maps a role") for e in errs), errs)
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "agentTypes": {"impl": ""}}))
        self.assertTrue(any(e.startswith("agentTypes maps a role") for e in self.run_cli("profile", cwd=proj, check=False)["errors"]),
                        "an empty name is not a silent opt-in to every tool")
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "helpers": {"x": {"describe": "d", "role": "impl"}}, "agentTypes": {"coord": 5, "nope": "t"}}))
        errs = self.run_cli("profile", cwd=proj, check=False)["errors"]
        self.assertTrue(any(e.startswith("helper x: role must be one of scout, runner") for e in errs), errs)
        self.assertTrue(any(e.startswith("agentTypes maps a role") for e in errs), errs)
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({
            "repo": "acme/widgets", "helpers": {"x": {"describe": "d", "role": "runner"}}, "agentTypes": {"coord": [], "impl": "my-impl"}}))
        self.assertNotIn("errors", self.run_cli("profile", cwd=proj))

    def test_profile_refuses_a_bad_setup_wait(self):
        proj = self.make_project()
        for bad in ("8m", 600, 0, True):
            (proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "worktreeSetupWait": bad}))
            r = self.run_cli("profile", cwd=proj, check=False)
            self.assertFalse(r["ok"], bad)
            self.assertTrue(any(e.startswith("worktreeSetupWait") for e in r["errors"]), r)

    def test_worktree_setup_reruns_when_its_call_was_cut_off(self):
        proj = self.make_project()
        (proj / ".lanewright" / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "worktreeSetup": "echo run >> ../runs"}))
        prof = self.run_cli("profile", "--write", cwd=proj)
        self.env["LW_STATE"] = prof["state"]
        self.run_cli("worktree", "--run", "r", "--lane", "a")
        # The agent call died during the setup: the state says not done, nothing runs any more.
        self.run_cli("state", "--run", "r", "--lane", "a", "--set", "setup_ok=false")
        (Path(prof["state"]) / "r" / "lanes" / "a" / "setup-impl.rc").unlink()
        again = self.run_cli("worktree", "--run", "r", "--lane", "a")
        self.assertTrue(again["setup"]["ok"])
        self.assertEqual((Path(prof["worktrees"]) / "runs").read_text(), "run\nrun\n")

    def test_ci_wait_reads_every_page_and_commit_statuses(self):
        fake = Path(self.tmp.name) / "fakegh"
        fake.mkdir()
        gh = Path(self.tmp.name) / "gh"
        gh.write_text("#!/usr/bin/env python3\nimport os,sys\np=sys.argv[2].replace('/','_').replace('?','_').replace('&','_')\n"
                      "f=os.path.join(os.environ['FAKE_GH'],p+'.json')\nsys.stdout.write(open(f).read() if os.path.exists(f) else '{}')\n")
        gh.chmod(0o755)
        self.write_profile(dict(PROFILE, requiredChecks=["test", "legacy-ci"]))
        self.env.update(LW_GH=str(gh), FAKE_GH=str(fake), LW_CI_POLL="0.05")
        head = "a" * 40
        base = f"repos_acme_widgets_commits_{head}_"
        page1 = [{"id": i, "name": f"job{i}", "status": "completed", "conclusion": "success"} for i in range(100)]
        (fake / (base + "check-runs_per_page=100_page=1.json")).write_text(json.dumps({"check_runs": page1}))
        (fake / (base + "check-runs_per_page=100_page=2.json")).write_text(json.dumps(
            {"check_runs": [{"id": 200, "name": "test", "status": "completed", "conclusion": "success"}]}))
        (fake / (base + "status_per_page=100.json")).write_text(json.dumps({"statuses": [{"id": 1, "context": "legacy-ci", "state": "pending"}]}))
        r = self.run_cli("ci-wait", "--run", "r", "--head", head, "--wait", "0")
        self.assertEqual((r["state"], r["pending"]), ("pending", ["legacy-ci"]), "the status counts, the second page is read")
        (fake / (base + "status_per_page=100.json")).write_text(json.dumps({"statuses": [{"id": 1, "context": "legacy-ci", "state": "failure",
                                                                                         "target_url": "https://ci.example/1"}]}))
        r = self.run_cli("ci-wait", "--run", "r", "--head", head, "--wait", "0")
        self.assertEqual((r["state"], r["failed"][0]["name"]), ("failure", "legacy-ci"))
        (fake / (base + "status_per_page=100.json")).write_text(json.dumps({"statuses": [{"id": 1, "context": "legacy-ci", "state": "success"}]}))
        self.assertEqual(self.run_cli("ci-wait", "--run", "r", "--head", head, "--wait", "0")["passed"], 102)


if __name__ == "__main__":
    unittest.main()
