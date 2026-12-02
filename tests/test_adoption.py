"""Run adoption by the Node CLI (docs/refactor-plan.md, "Upgrade path"), and the rollback check:
a state dir the Node CLI wrote is still read by the Python CLI."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

if __package__:
    from ._cli import CLI_PATH, REPO_ROOT, cli_run
else:
    from _cli import CLI_PATH, REPO_ROOT, cli_run

NODE_CLI = CLI_PATH is not None and CLI_PATH.suffix == ".mjs"
PROFILE = {"repo": "acme/widgets", "root": "/nonexistent", "base": "main", "integrate": "local"}
PLAN = {"integrate": "local", "lanes": [{"slug": "a", "issues": [1]}, {"slug": "b", "issues": [2]}]}
# The 0-byte lock files only the Python CLI leaves in a run directory.
PYTHON_LOCKS = ["lanes/a/.state.lock", "lanes/a/box/impl/.seq.lock", ".claim.lock", "locks/.merge.lock"]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / "state"
        self.state.mkdir()
        (self.state / "profile.json").write_text(json.dumps(dict(PROFILE, worktrees=str(Path(self.tmp.name) / "wt"))))
        self.env = dict(os.environ, LW_STATE=str(self.state), LW_POLL="0.05")

    def tearDown(self):
        self.tmp.cleanup()

    def new_run(self, run="r", locks=()):
        """A run directory as the session saves it: plan.json only, plus any leftover lock files."""
        rd = self.state / run
        rd.mkdir()
        (rd / "plan.json").write_text(json.dumps(PLAN))
        for rel in locks:
            (rd / rel).parent.mkdir(parents=True, exist_ok=True)
            (rd / rel).touch()
        return rd

    def run_cli(self, *args):
        return cli_run(*args, env=self.env)

    def ok(self, *args):
        r = self.run_cli(*args)
        self.assertEqual(r.returncode, 0, f"{args}: {r.stderr}")
        return json.loads(r.stdout) if r.stdout.strip() else None


@unittest.skipUnless(NODE_CLI, "run adoption is the Node CLI's (LW_CLI=\"node cli/lw.mjs\")")
class AdoptionTest(Base):
    def test_a_new_run_is_adopted_silently(self):
        rd = self.new_run()
        self.assertEqual(self.ok("status", "--run", "r"), {"lines": []})
        self.assertTrue((rd / ".lw-runtime").exists(), "the first command on the run adopts it")
        self.assertEqual(self.ok("claim", "--run", "r", "--worker", "w1", "--wait", "0")["lane"], "a")
        self.assertEqual(self.ok("release-worker", "--run", "r", "--worker", "w1"), {"released": ["a"]})
        self.assertEqual(sorted(p.name for p in rd.rglob("*.lock")), [], "the Node CLI leaves no Python-style lock file")

    def test_a_python_run_refuses_only_new_work_until_resume(self):
        message = "run started under the Python CLI: stop its workflows, then run lw resume --run {}\n"
        for i, lock in enumerate(PYTHON_LOCKS):
            run = f"p{i}"
            with self.subTest(lock=lock):
                rd = self.new_run(run, [lock])
                refused = [
                    ("release-worker", "--run", run, "--worker", "w1"),
                    ("claim", "--run", run, "--worker", "w1", "--wait", "0"),
                    ("claim", "--run", run, "--worker", "w1", "--done", "b=merged", "--wait", "0"),
                    ("take", "--run", run, "--broker", "merge", "--requeue", "--wait", "0"),
                    ("worktree", "--run", run, "--lane", "a"),
                ]
                for args in refused:
                    r = self.run_cli(*args)
                    self.assertEqual((r.returncode, r.stdout, r.stderr), (1, "", message.format(run)), args)
                self.assertEqual(self.ok("state", "--run", run, "--lane", "b")["status"], "merged",
                                 "a refused claim still records the lanes its worker finished")
                self.ok("send", "--run", run, "--lane", "a", "--box", "impl", "--kind", "final", "--data", "{}")
                self.assertEqual([m["kind"] for m in self.ok("recv", "--run", run, "--lane", "a", "--box", "impl")["messages"]], ["final"])
                self.ok("state", "--run", run, "--lane", "a", "--set", "status=merged")
                self.ok("claim", "--run", run, "--worker", "w1", "--done", "a=merged", "--record-only")
                self.ok("take", "--run", run, "--broker", "merge", "--wait", "0")
                self.ok("finish-track", "--run", run, "--track", "t1")
                self.ok("status", "--run", run)
                self.ok("stop", "--run", run, "--drain")
                self.assertFalse((rd / ".lw-runtime").exists(), "a Python-era run is never adopted silently")
                self.assertEqual(self.ok("resume", "--run", run), {"resumed": True, "cleared": ["DRAIN"]})
                self.assertTrue((rd / ".lw-runtime").exists(), "resume adopts the run")
                self.assertEqual(self.ok("release-worker", "--run", run, "--worker", "w1"), {"released": []})
                self.ok("take", "--run", run, "--broker", "merge", "--requeue", "--wait", "0")
                self.assertEqual(self.ok("claim", "--run", run, "--worker", "w1", "--wait", "0")["done"], True)


@unittest.skipUnless(shutil.which("node") and (REPO_ROOT / "cli" / "lw.mjs").exists(), "needs node and cli/lw.mjs")
class RollbackTest(Base):
    def test_the_python_cli_reads_a_state_dir_the_node_cli_wrote(self):
        rd = self.new_run()
        node = ["node", str(REPO_ROOT / "cli" / "lw.mjs")]
        py = [sys.executable, str(REPO_ROOT / "tests" / "reference" / "lw_py.py")]

        def run(cli, *args):
            r = subprocess.run([*cli, *args], env=self.env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f"{cli[0]} {args}: {r.stderr}")
            return json.loads(r.stdout)

        self.assertEqual(run(node, "claim", "--run", "r", "--worker", "w1", "--wait", "0")["lane"], "a")
        run(node, "state", "--run", "r", "--lane", "a", "--set", "stage=review", "pr=7")
        run(node, "send", "--run", "r", "--lane", "a", "--box", "review", "--kind", "ready", "--data", '{"pr": 7}')
        self.assertTrue((rd / ".lw-runtime").exists())
        st = run(py, "state", "--run", "r", "--lane", "a")
        self.assertEqual((st["stage"], st["pr"], st["claim"]["worker"]), ("review", 7, "w1"))
        got = run(py, "recv", "--run", "r", "--lane", "a", "--box", "review")
        self.assertEqual([(m["kind"], m["data"]) for m in got["messages"]], [("ready", {"pr": 7})])
        self.assertEqual(run(py, "claim", "--run", "r", "--worker", "w2", "--wait", "0")["lane"], "b")
        self.assertEqual(run(node, "status", "--run", "r")["lines"][0].split("|")[:4], ["a", "active", "review", "7"])


if __name__ == "__main__":
    unittest.main()
