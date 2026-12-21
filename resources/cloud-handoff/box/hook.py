#!/usr/bin/env python3
"""Claude Code hook on the cloud box: forwards events of handed-off agents to the overseer.

Only sessions started by `handoff out` carry HANDOFF_NODE; for every other Claude session on the
box (summaries, manual use) this exits at once and changes nothing. A PermissionRequest waits for
the overseer's answer (Telegram Allow / Deny, or a timeout that denies).
"""
import json, os, sys, urllib.request

node = os.environ.get('HANDOFF_NODE')
if not node:
    sys.exit(0)
try:
    payload = json.loads(sys.stdin.read() or '{}')
except ValueError:
    sys.exit(0)
event = payload.get('hook_event_name', '')
body = json.dumps({'node': node, 'tab': os.environ.get('HANDOFF_TAB', ''), 'event': event,
                   'payload': payload}).encode()
req = urllib.request.Request('http://127.0.0.1:8021/hook', data=body, headers={'Content-Type': 'application/json'})
try:
    out = urllib.request.urlopen(req, timeout=880 if event == 'PermissionRequest' else 5).read().decode()
except Exception:
    sys.exit(0)            # overseer down: Claude carries on as if there were no hook
if out.strip():
    print(out)
