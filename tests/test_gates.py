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
        self.assertEqual((prof["integrate"], prof["gates"]), ("squash", [{"kind": "ci", "name": "ci"}]))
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
        self.assertEqual(self.cli("profile", cwd=self.proj)["gates"], [])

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
        runs = f"repos/acme/widgets/commits/{head}/check-runs?per_page=100"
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


if __name__ == "__main__":
    unittest.main()
