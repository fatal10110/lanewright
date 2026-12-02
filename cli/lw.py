#!/usr/bin/env python3
"""Forwarder: lw runs on Node now (cli/lw.mjs). Old sessions, saved profiles and stopTools that run
`python3 <plugin>/cli/lw.py ...` reach the Node CLI through this file, with the same arguments,
stdin, working directory, environment and exit code. It stays for one release: it is removed in the release after 0.2.0."""
import os
import sys

LW_MJS = os.path.join(os.path.dirname(os.path.realpath(__file__)), "lw.mjs")
try:
    os.execvp("node", ["node", LW_MJS, *sys.argv[1:]])
except OSError as e:
    sys.stderr.write(f"lw: cannot run Node.js ({e.strerror}); lw needs Node.js 22.13 or later on PATH: {LW_MJS}\n")
    sys.exit(1)
