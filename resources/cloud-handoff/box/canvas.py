#!/usr/bin/env python3
"""nodeterm.sh stand-in on the cloud box: forwards a canvas verb to the overseer and prints its answer.

Installed at the Mac's shim path, so a handed-off manager's `sh ".../canvas-control/nodeterm.sh"
open-claude ...` keeps working. The caller is the session's HANDOFF_NODE (set by `handoff out` and
by the overseer when it opens a station).
"""
import json, os, sys, urllib.request

node = os.environ.get('HANDOFF_NODE') or os.environ.get('NODETERM_NODE_ID')
if not node:
    print('nodeterm canvas control: this shell is not a handed-off session on the cloud box', file=sys.stderr)
    sys.exit(2)
body = json.dumps({'node': node, 'argv': sys.argv[1:]}).encode()
req = urllib.request.Request('http://127.0.0.1:8021/canvas', data=body, headers={'Content-Type': 'application/json'})
try:
    res = json.loads(urllib.request.urlopen(req, timeout=60).read() or b'{}')
except Exception as e:
    print(f'nodeterm canvas control: the cloud box overseer is not answering ({e})', file=sys.stderr)
    sys.exit(2)
out = res.get('out', '')
print(out, file=sys.stdout if res.get('code', 1) == 0 else sys.stderr)
sys.exit(res.get('code', 1))
