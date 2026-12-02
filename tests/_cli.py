"""The CLI under test, shared by every test module.

`LW_CLI` names the command that runs the CLI (default `python3 tests/reference/lw_py.py`, the
Python reference implementation; `LW_CLI="node cli/lw.mjs"` runs the same tests against Node). It is split
with `shlex.split`; a token naming a file relative to the repository root becomes that
file's absolute path, so the tests can run the CLI from any working directory.
`CLI_PATH` is the CLI's own file: the last such token, or, when `LW_CLI` is a single
command found on PATH, that command; otherwise None.
"""
import os
import shlex
import shutil
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CLI = "python3 tests/reference/lw_py.py"


def _resolve(token):
    path = Path(token)
    if not path.is_absolute():
        path = REPO_ROOT / path
    return path.resolve() if path.is_file() else None


def _argv(spec):
    argv, script = [], None
    for token in shlex.split(spec):
        path = _resolve(token)
        if path is None:
            argv.append(token)
        else:
            argv.append(str(path))
            script = path
    if not argv:
        raise ValueError("LW_CLI is empty")
    if script is None and len(argv) == 1:
        found = shutil.which(argv[0])
        script = Path(found).resolve() if found else None
    return argv, script


CLI_ARGV, CLI_PATH = _argv(os.environ.get("LW_CLI") or DEFAULT_CLI)


def cli_run(*args, **kw):
    """Run the CLI under test with `args`; returns the CompletedProcess (text, captured)."""
    kw = {"text": True, "capture_output": True, **kw}
    return subprocess.run([*CLI_ARGV, *map(str, args)], **kw)
