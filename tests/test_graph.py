"""Dependency-graph plans: validation, levels and conflicts, and workers claiming lanes."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "cli" / "lw.py"


def lane(slug, **kw):
    return dict({"slug": slug, "issues": [1]}, **kw)


class GraphTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / "state"
        (self.state / "r").mkdir(parents=True)
        (self.state / "profile.json").write_text(json.dumps({"repo": "acme/widgets", "root": "/nonexistent"}))
        self.env = dict(os.environ, LW_STATE=str(self.state), LW_POLL="0.05")

    def tearDown(self):
        self.tmp.cleanup()

    def cli(self, *args, check=True):
        r = subprocess.run([sys.executable, str(SCRIPT), *args], text=True, capture_output=True, env=self.env)
        if check and r.returncode:
            self.fail(f"{args}: {r.stderr or r.stdout}")
        return json.loads(r.stdout) if r.stdout.strip() else None

    def plan(self, lanes, **kw):
        plan = dict({"lanes": lanes}, **kw)
        (self.state / "r" / "plan.json").write_text(json.dumps(plan))
        return self.state / "r" / "plan.json"

    def claim(self, worker="w1", *extra, wait="0"):
        return self.cli("claim", "--run", "r", "--worker", worker, "--wait", wait, *extra)

    def set(self, slug, status):
        self.cli("state", "--run", "r", "--lane", slug, "--set", f"status={status}")

    # ---- validation and the graph view -----------------------------------------

    def test_validate_graph(self):
        p = self.plan([lane("a", deps=["c"]), lane("b", deps=["a", "zz"]), lane("c", deps=["b"]), lane("d", deps=["d"]),
                       lane("e", touches="src/")])
        errs = self.cli("validate", str(p), check=False)["errors"]
        self.assertIn("b: unknown dep zz", errs)
        self.assertIn("d: depends on itself", errs)
        self.assertIn("e: touches must be a list of strings", errs)
        self.assertTrue(any(e.startswith("dependency cycle: ") and "a" in e and "c" in e for e in errs), errs)
        p = self.plan([lane("a")], tracks=["A"])
        self.assertIn("a plan has either lanes (a dependency graph) or waves and tracks, not both", self.cli("validate", str(p), check=False)["errors"])
        p = self.plan([lane("a"), lane("b", deps=["a"])])
        self.assertTrue(self.cli("validate", str(p))["ok"])

    def test_graph_levels_conflicts_and_mermaid(self):
        p = self.plan([lane("core", touches=["src/net/"]), lane("retry", deps=["core"], touches=["src/net/retry.go"]),
                       lane("docs", tasks=["write docs"], issues=[], deps=["retry"]), lane("ui", hot=["theme"]),
                       lane("icons", hot=["theme"])])
        g = self.cli("graph", str(p))
        self.assertEqual(g["levels"], [["core", "ui", "icons"], ["retry"], ["docs"]])
        self.assertIn(["core", "retry", "touches src/net ~ src/net/retry.go"], g["conflicts"])
        self.assertIn(["ui", "icons", "hot theme"], g["conflicts"])
        self.assertIn("core --> retry", g["mermaid"])
        self.assertIn('docs["docs<br/>1 task(s)"]', g["mermaid"])

    # ---- claiming -------------------------------------------------------------

    def test_claims_follow_deps_and_conflicts(self):
        self.plan([lane("a", touches=["src/a"]), lane("b", deps=["a"]), lane("c", touches=["src/a/x.go"]), lane("d")])
        self.assertEqual(self.claim("w1")["lane"], "a")
        self.assertEqual(self.claim("w2")["lane"], "d", "b waits for a; c overlaps a's touches")
        self.assertEqual(self.claim("w3"), {"wait": True})
        self.set("a", "merged")
        got = self.claim("w1", "--done", "a=merged")
        self.assertEqual(got["lane"], "b")
        self.assertEqual(self.claim("w3")["lane"], "c", "a is done, so c no longer conflicts")
        self.assertEqual(self.claim("w1", "--done", "b=merged"), {"wait": True}, "c and d still run")
        self.claim("w2", "--done", "d=no_change")
        r = self.claim("w3", "--done", "c=merged")
        self.assertEqual((r["done"], r["skipped"], r["waiting_owner"]), (True, [], []))
        st = self.cli("state", "--run", "r", "--lane", "d")
        self.assertEqual((st["status"], st["claim"]["done"]), ("no_change", True), "--done records engine-only outcomes")

    def test_dead_deps_skip_and_owner_waits(self):
        self.plan([lane("a"), lane("b", deps=["a"]), lane("c", deps=["b"]), lane("s"), lane("t", deps=["s"])])
        self.assertEqual(self.claim("w1")["lane"], "a")
        self.assertEqual(self.claim("w2")["lane"], "s")
        self.assertEqual(self.claim("w1", "--done", "a=failed"), {"wait": True}, "s still runs")
        for slug in ("b", "c"):
            self.assertEqual(self.cli("state", "--run", "r", "--lane", slug)["status"], "skipped", "skips spread down the graph")
        self.set("s", "awaiting_owner")
        r = self.claim("w2", "--done", "s=awaiting_owner")
        self.assertEqual((r["done"], r["skipped"], r["waiting_owner"]), (True, [], ["t"]))
        self.assertEqual(self.cli("state", "--run", "r", "--lane", "t").get("status"), None, "t stays pending for a relaunch")
        # The owner approved and s merged: a relaunch (new epoch) runs t.
        self.set("s", "merged")
        self.assertEqual(self.claim("w1", "--epoch", "2")["lane"], "t")

    def test_resume_and_retry(self):
        self.plan([lane("a"), lane("b"), lane("c", deps=["b"])])
        self.assertEqual(self.claim("w1")["lane"], "a")
        self.cli("state", "--run", "r", "--lane", "a", "--set", "stage=fix", "--set", "pr=9")
        self.set("b", "unresolved")
        # The run restarts with a new epoch: a resumes from its saved state; b ended unresolved.
        got = self.claim("w1", "--epoch", "2")
        self.assertEqual((got["lane"], got["prev"]["stage"], got["prev"]["pr"], got["retried"]), ("a", "fix", 9, False))
        self.assertEqual(got["prev_line"], "a|active|fix|9|")
        self.assertEqual(self.claim("w2", "--epoch", "2"), {"wait": True}, "a still runs")
        self.assertEqual(self.cli("state", "--run", "r", "--lane", "c")["status"], "skipped", "b will not land")
        # Retrying b and c: b runs again with a fresh budget, and c waits for it instead of skipping.
        self.set("a", "merged")
        got = self.claim("w1", "--epoch", "3", "--retry", "b,c")
        self.assertEqual((got["lane"], got["retried"]), ("b", True))
        self.assertEqual(self.claim("w2", "--epoch", "3", "--retry", "b,c"), {"wait": True})
        self.set("b", "merged")
        got = self.claim("w2", "--epoch", "3", "--retry", "b,c")
        self.assertEqual((got["lane"], got["retried"]), ("c", True))
        self.assertEqual(self.claim("w1", "--epoch", "3", "--retry", "b,c", "--done", "b=merged"), {"wait": True},
                         "a retried lane is claimed once per epoch")

    def test_stopped_lanes_resume_on_relaunch(self):
        self.plan([lane("a"), lane("b", deps=["a"])])
        self.claim("w1")
        self.claim("w1", "--done", "a=stopped")
        self.assertEqual(self.cli("state", "--run", "r", "--lane", "a")["status"], "stopped")
        self.assertEqual(self.claim("w1", "--epoch", "2")["lane"], "a", "a stopped lane is not finished")

    def test_worker_restart_releases_its_claims(self):
        self.plan([lane("a"), lane("b")])
        self.assertEqual(self.claim("w1")["lane"], "a")
        self.assertEqual(self.claim("w2")["lane"], "b")
        self.assertEqual(self.claim("w3"), {"wait": True})
        self.assertEqual(self.cli("release-worker", "--run", "r", "--worker", "w1")["released"], ["a"])
        self.assertEqual(self.claim("w1")["lane"], "a", "the restarted worker resumes its lane")

    def test_claim_waits_for_a_lane_to_finish(self):
        self.plan([lane("a"), lane("b", deps=["a"])])
        self.claim("w1")

        def finish():
            time.sleep(0.4)
            self.set("a", "merged")
        t = threading.Thread(target=finish)
        t.start()
        got = self.claim("w2", wait="5")
        t.join()
        self.assertEqual(got["lane"], "b")

    def test_stop_and_drain(self):
        self.plan([lane("a"), lane("b"), lane("c")])
        self.claim("w1")
        self.cli("stop", "--run", "r", "--drain")
        r = self.claim("w2")
        self.assertEqual(r, {"wait": True}, "draining: nothing new starts while a runs")
        r = self.claim("w1", "--done", "a=merged")
        self.assertEqual((r["done"], r["drain"], r["pending"]), (True, True, ["b", "c"]))
        self.cli("stop", "--run", "r")
        self.assertEqual(self.claim("w1"), {"stop": True})

    def test_record_only_claims_nothing(self):
        self.plan([lane("a"), lane("b")])
        self.claim("w1")
        self.assertEqual(self.claim("w1", "--done", "a=failed", "--record-only"), {"recorded": True})
        self.assertEqual(self.cli("state", "--run", "r", "--lane", "a")["status"], "failed")
        self.assertIsNone(self.cli("state", "--run", "r", "--lane", "b").get("claim"))

    def test_example_graph_plan(self):
        plan = SCRIPT.parents[1] / "examples" / "plan.graph.json"
        self.assertTrue(self.cli("validate", str(plan))["ok"])
        g = self.cli("graph", str(plan))
        self.assertEqual(g["levels"], [["retry-policy", "metrics"], ["retry-client"], ["retry-metrics", "retry-docs"]])
        self.assertIn(["retry-client", "retry-metrics", "touches src/net/client.go ~ src/net/client.go"], g["conflicts"])

    def test_claim_needs_a_graph_plan(self):
        (self.state / "r" / "plan.json").write_text(json.dumps({"tracks": ["A"], "waves": []}))
        r = subprocess.run([sys.executable, str(SCRIPT), "claim", "--run", "r", "--worker", "w1", "--wait", "0"],
                           capture_output=True, text=True, env=self.env)
        self.assertIn("not a dependency-graph plan", r.stderr)


if __name__ == "__main__":
    unittest.main()
