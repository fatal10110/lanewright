"""Tests for the Node toolchain: scripts/check-engine.mjs, scripts/build.mjs, the engine tsconfig.

They need `npm ci` (typescript, esbuild); without node_modules they are skipped.
"""
import json
import os
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HAVE_DEPS = (ROOT / 'node_modules' / 'typescript').is_dir() and (ROOT / 'node_modules' / 'esbuild').is_dir()
NODE = shutil.which('node')


def node(*args, cwd=ROOT, stdin=None):
    return subprocess.run([NODE, *args], cwd=cwd, input=stdin, capture_output=True, text=True)


@unittest.skipUnless(NODE and HAVE_DEPS, 'needs node and `npm ci`')
class ToolingCase(unittest.TestCase):
    def setUp(self):
        # Inside the repository (a dot directory, which the type-check skips) so that node_modules
        # resolves the way it does for the real sources.
        self.tmp = Path(tempfile.mkdtemp(prefix='.tmp-tooling-', dir=ROOT))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def write(self, rel, text):
        path = self.tmp / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(text))
        return path


class CheckEngineTest(ToolingCase):
    META = "export const meta = { name: 'x', phases: [{ title: 'A', n: -1, ok: true, none: null }] }\n"

    def check(self, body, meta=META):
        path = self.write('lanes.js', meta + body)
        return node('scripts/check-engine.mjs', str(path))

    def test_current_engine_passes(self):
        r = node('scripts/check-engine.mjs')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('check-engine: ok', r.stdout)

    def test_engine_with_date_now_fails(self):
        src = (ROOT / 'engine' / 'lanes.js').read_text()
        src = src.replace('\nreturn await trackMain()', '\nconst t = Date.now()\nreturn await trackMain()')
        self.assertIn('Date.now()', src)
        path = self.write('lanes.js', src)
        r = node('scripts/check-engine.mjs', str(path))
        self.assertEqual(r.returncode, 1)
        self.assertIn('forbidden in the engine: Date', r.stderr)

    def test_each_forbidden_use_fails(self):
        cases = {
            'const t = Date.now()': 'Date',
            'const d = new Date()': 'Date',
            'const r = Math.random()': 'Math.random',
            "const r = Math['random']()": 'Math.random',
            'const t = performance.now()': 'performance',
            'const u = crypto.randomUUID()': 'crypto',
            'setTimeout(() => 1, 5)': 'setTimeout',
            'const e = process.env.HOME': 'process',
            'const { env } = process': 'process',
            "const fs = require('fs')": 'require(',
            "import fs from 'node:fs'": 'import',
            "const m = await import('node:fs')": 'import',
            'const u = import.meta.url': 'import',
            "export { x } from './x.js'": 'import',
        }
        for body, word in cases.items():
            with self.subTest(body=body):
                r = self.check(body + '\nreturn 1\n')
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn(f'forbidden in the engine: {word}', r.stderr)

    def test_words_in_strings_comments_and_property_names_pass(self):
        body = '''\
            // the process waits on Date and crypto; setTimeout is not available
            const note = 'process the Date with crypto, performance, require(x), import x, Math.random'
            const tpl = `no ${note} setTimeout ${'process'}`
            const o = { process: 1, Date: 2, crypto() { return 3 }, 'setTimeout': 4 }
            const v = o.process + o.Date + state.performance
            const { process: p } = o
            return await main(note, tpl, v, p)
            '''
        r = self.check(textwrap.dedent(body))
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_meta_must_be_a_pure_literal(self):
        cases = {
            "export const meta = { name: NAME }\n": 'NAME',
            "export const meta = { name: `a${b}` }\n": '`a${b}`',
            "export const meta = { name: f() }\n": 'f()',
            "export const meta = { ...base }\n": '...base',
            "export const meta = { [k]: 1 }\n": '[k]',
            "export const meta = { name }\n": 'name',
            "export const meta = { phases: ['a', x] }\n": 'x',
            "export let meta = { name: 'x' }\n": 'const',
            "const meta = { name: 'x' }\n": 'exactly one',
        }
        for meta, shown in cases.items():
            with self.subTest(meta=meta):
                r = self.check('return 1\n', meta=meta)
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn(shown, r.stderr)

    def test_syntax_error_fails(self):
        r = self.check('const = 1\n')
        self.assertEqual(r.returncode, 1)
        self.assertIn('syntax error', r.stderr)


class EngineTsconfigTest(ToolingCase):
    def tsc(self, base, source):
        self.write('x.ts', source)
        self.write('tsconfig.json', json.dumps({'extends': str(ROOT / base), 'include': ['x.ts']}))
        return node(str(ROOT / 'node_modules' / 'typescript' / 'bin' / 'tsc'), '-p', str(self.tmp), '--pretty', 'false')

    def test_engine_rejects_node_modules_and_globals(self):
        cases = {
            "import fs from 'node:fs'\nexport const n = fs\n": "Cannot find name 'node:fs'",
            'export const e = process.env\n': "Cannot find name 'process'",
            'setTimeout(() => 1, 5)\n': "Cannot find name 'setTimeout'",
        }
        for source, error in cases.items():
            with self.subTest(source=source):
                r = self.tsc('src/engine/tsconfig.json', source)
                self.assertNotEqual(r.returncode, 0)
                self.assertIn(error, r.stdout)

    def test_engine_accepts_es2022(self):
        r = self.tsc('src/engine/tsconfig.json', 'export const y: boolean = Object.hasOwn({}, "a")\n')
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_cli_accepts_node(self):
        r = self.tsc('src/cli/tsconfig.json', "import fs from 'node:fs'\nexport const n: boolean = fs.existsSync(process.cwd())\nsetTimeout(() => 1, 5)\n")
        self.assertEqual(r.returncode, 0, r.stdout)


class BuildTest(ToolingCase):
    def test_no_sources_builds_nothing(self):
        r = node('scripts/build.mjs', str(self.tmp))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('nothing to build', r.stdout)
        self.assertEqual(list(self.tmp.iterdir()), [])

    def test_builds_each_output_from_its_source(self):
        self.write('src/engine/meta.json', '{"name": "demo", "phases": [{"title": "A"}]}')
        self.write('src/engine/util.ts', 'export const twice = (n: number): number => n * 2\n')
        self.write('src/engine/main.ts', '''\
            import { twice } from './util.ts'
            type Api = { agent: unknown; parallel: unknown; log: (s: string) => void; phase: unknown }
            export async function main(api: Api, args: { n: number }): Promise<number> {
              api.log('main ran')
              return twice(args.n)
            }
            ''')
        self.write('src/cli/main.ts', "console.log('main says ' + process.argv.length)\n")
        self.write('src/cli/entry.ts', "console.log('entry')\nawait import('./lw-main.mjs')\n")
        (self.tmp / 'cli').mkdir()
        (self.tmp / 'engine').mkdir()

        r = node('scripts/build.mjs', str(self.tmp))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('cli/lw.mjs, cli/lw-main.mjs, engine/lanes.js', r.stdout)

        engine = (self.tmp / 'engine' / 'lanes.js').read_text()
        lines = engine.splitlines()
        self.assertIn('GENERATED', lines[0])
        self.assertIn('Do not edit', lines[0])
        self.assertEqual(lines[1], 'export const meta = {')
        self.assertIn('var __lw = (() => {', engine)
        self.assertEqual(lines[-1], 'return await __lw.main({ agent, parallel, log, phase }, args)')
        self.assertEqual(node('scripts/check-engine.mjs', str(self.tmp / 'engine' / 'lanes.js')).returncode, 0)

        # Run it the way the Workflow tool (and the simulation) does: a script body with the globals.
        run = node('--input-type=module', '-e', textwrap.dedent('''\
            import { readFileSync } from 'node:fs'
            const src = readFileSync(process.argv[1], 'utf8').replace('export const meta =', 'const meta =')
            const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
            const logs = []
            const r = await new AsyncFunction('args', 'agent', 'parallel', 'log', 'phase', src)({ n: 21 }, null, null, (s) => logs.push(s), null)
            console.log(JSON.stringify({ r, logs }))
            '''), str(self.tmp / 'engine' / 'lanes.js'))
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), {'r': 42, 'logs': ['main ran']})

        entry = self.tmp / 'cli' / 'lw.mjs'
        text = entry.read_text().splitlines()
        self.assertEqual(text[0], '#!/usr/bin/env node')
        self.assertIn('GENERATED', text[1])
        self.assertTrue(os.access(entry, os.X_OK))
        self.assertIn('GENERATED', (self.tmp / 'cli' / 'lw-main.mjs').read_text().splitlines()[0])
        run = subprocess.run([str(entry), 'a'], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stdout, 'entry\nmain says 3\n')

    def test_only_existing_sources_are_built(self):
        self.write('src/cli/main.ts', "console.log('main')\n")
        (self.tmp / 'cli').mkdir()
        hand = self.write('engine/lanes.js', '// hand-written\n')
        r = node('scripts/build.mjs', str(self.tmp))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((self.tmp / 'cli' / 'lw-main.mjs').exists())
        self.assertFalse((self.tmp / 'cli' / 'lw.mjs').exists())
        self.assertEqual(hand.read_text(), '// hand-written\n')


if __name__ == '__main__':
    unittest.main()
