#!/usr/bin/env bash
# Example executor wrapper for lanewright: run one task through the Codex CLI.
#
# Usage: codex-exec.sh <write|read> <task-file> <worktree>
#   write -> codex runs with the workspace-write sandbox (it may edit files under <worktree>)
#   read  -> codex runs with the read-only sandbox
# The task file is sent on stdin. The wrapper prints Codex's last message to stdout and exits with
# Codex's exit code. Codex's own output goes to stderr, so `lw exec` keeps it in the log.
#
# The flags below were read from `codex exec --help` of @openai/codex 0.175.0. Check them against
# your installed version. This script was tested against a fake `codex` only
# (tests/cli/exec-example-codex.test.ts), never against a real Codex account.
#
# It adds no sandbox-bypass flag and holds no credential: Codex reads its key from the environment
# variable the profile's executor `env` list names (see profile.json).
#
# Errors (missing codex, missing task file, unknown mode, bad arguments) print one line on stderr
# and exit 2 (codex missing: 127).
set -u

if [ "$#" -ne 3 ]; then
  echo "codex-exec: usage: codex-exec.sh <write|read> <task-file> <worktree>" >&2
  exit 2
fi
mode=$1
task=$2
worktree=$3

case "$mode" in
  write) sandbox=workspace-write ;;
  read) sandbox=read-only ;;
  *) echo "codex-exec: unknown mode '$mode' (use write or read)" >&2; exit 2 ;;
esac
if [ ! -f "$task" ]; then
  echo "codex-exec: task file '$task' not found" >&2
  exit 2
fi
if ! command -v codex >/dev/null 2>&1; then
  echo "codex-exec: codex is not on PATH (npm install -g @openai/codex)" >&2
  exit 127
fi

out=$(mktemp "${TMPDIR:-/tmp}/codex-exec.XXXXXX") || { echo "codex-exec: mktemp failed" >&2; exit 2; }
trap 'rm -f "$out"' EXIT

rc=0
codex exec --ephemeral --color never -C "$worktree" -s "$sandbox" -o "$out" - < "$task" >&2 || rc=$?

# The last message goes last, so it is what the tail of the call's log shows.
cat "$out"
exit "$rc"
