"""cli/lw.py is a forwarder to the Node CLI (cli/lw.mjs): same output, exit code and working
directory, through a symlink too, and a plain stderr message (no traceback) when node is missing.
It runs cli/lw.py directly, whatever LW_CLI names."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
FORWARDER = REPO_ROOT / "cli" / "lw.py"
LW_MJS = REPO_ROOT / "cli" / "lw.mjs"


@unittest.skipUnless(shutil.which("node") and LW_MJS.exists(), "needs node and cli/lw.mjs")
class ForwarderTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def both(self, *args, **kw):
        kw = {"capture_output": True, "text": True, "cwd": self.dir, **kw}
        py = subprocess.run([sys.executable, str(FORWARDER), *args], **kw)
        node = subprocess.run(["node", str(LW_MJS), *args], **kw)
        return py, node

    def test_same_output_and_exit_code_as_the_node_cli(self):
        # A relative --state resolves against the caller's working directory, as with Node.
        py, node = self.both("--state", "st", "status", "--run", "x")
        self.assertEqual((py.returncode, py.stdout), (node.returncode, node.stdout))
        json.loads(py.stdout)
        py, node = self.both("--state", "st", "no-such-command")
        self.assertNotEqual(node.returncode, 0)
        self.assertEqual((py.returncode, py.stdout, py.stderr), (node.returncode, node.stdout, node.stderr))

    def test_stdin_reaches_the_node_cli(self):
        plan = json.dumps({"lanes": [{"slug": "a", "issues": [1]}]})
        py, node = self.both("validate", "/dev/stdin", input=plan)
        self.assertEqual((py.returncode, json.loads(py.stdout)["ok"]), (0, True), py.stderr)
        self.assertEqual(py.stdout, node.stdout)

    def test_a_symlink_to_the_forwarder_still_finds_lw_mjs(self):
        link = self.dir / "lw.py"
        link.symlink_to(FORWARDER)
        r = subprocess.run([sys.executable, str(link), "--state", "st", "status", "--run", "x"],
                           capture_output=True, text=True, cwd=self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        json.loads(r.stdout)


class NoNodeTest(unittest.TestCase):
    def test_missing_node_exits_1_with_a_message_and_no_traceback(self):
        with tempfile.TemporaryDirectory() as empty:
            env = {**os.environ, "PATH": empty}
            r = subprocess.run([sys.executable, str(FORWARDER), "status", "--run", "x"],
                               capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, "")
        self.assertIn("Node.js", r.stderr)
        self.assertNotIn("Traceback", r.stderr)


if __name__ == "__main__":
    unittest.main()
