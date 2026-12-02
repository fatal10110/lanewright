"""The threads gate falls back to REST on a GraphQL refusal, however long gh's message is: the
decision reads the whole message, not the last 300 characters that get printed."""
import json
import os
import tempfile
import unittest
from pathlib import Path

if __package__:
    from ._cli import CLI_PATH, cli_run
else:
    from _cli import CLI_PATH, cli_run

# A gh that refuses GraphQL with a long message naming GraphQL only at its start, and answers REST
# calls from JSON files in $FAKE_GH.
FAKE_GH = r'''#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if args[:2] == ["api", "graphql"]:
    sys.stderr.write("HTTP 403: GitHub GraphQL is not available in this environment. " + "Details follow. " * 40)
    sys.exit(1)
f = os.path.join(os.environ["FAKE_GH"], args[1].replace("/", "_").replace("?", "_") + ".json")
if not os.path.exists(f):
    sys.stderr.write("HTTP 404: " + args[1])
    sys.exit(1)
sys.stdout.write(open(f).read())
'''


@unittest.skipIf(CLI_PATH is not None and CLI_PATH.suffix == ".py",
                 "the Python CLI decides on the last 300 characters of the refusal (fixed in the Node CLI)")
class ThreadsRefusalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.state, self.fake = base / "state", base / "fakegh"
        self.state.mkdir()
        self.fake.mkdir()
        gh = base / "gh"
        gh.write_text(FAKE_GH)
        gh.chmod(0o755)
        (self.state / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "root": str(base / "proj"), "gates": ["threads"]}))
        self.env = dict(os.environ, LW_STATE=str(self.state), LW_GH=str(gh), FAKE_GH=str(self.fake), LW_CI_POLL="0.05")

    def tearDown(self):
        self.tmp.cleanup()

    def gate(self):
        r = cli_run("gate", "--run", "r", "--lane", "a", "--pr", "5", "--head", "b" * 40, "--gates", "threads", "--wait", "0", env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_a_long_graphql_refusal_still_falls_back_to_rest(self):
        threads = [{"id": "T1", "isResolved": False, "path": "a.go", "line": 3}]
        (self.fake / "repos_acme_widgets_pulls_5_ccr_review_threads.json").write_text(json.dumps(threads))
        r = self.gate()
        self.assertEqual((r["state"], [t["id"] for t in r["result"]["threads"]]), ("fail", ["T1"]), r)
        (self.fake / "repos_acme_widgets_pulls_5_ccr_review_threads.json").write_text("[]")
        self.assertEqual(self.gate()["state"], "pass")

    def test_a_failing_fallback_is_retried_like_any_gh_error(self):
        r = self.gate()  # no REST answer: the fallback's 404 counts as one failed attempt, not a crash
        self.assertEqual(r["state"], "pending", r)


if __name__ == "__main__":
    unittest.main()
