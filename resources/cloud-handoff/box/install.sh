#!/bin/sh
# Installs or updates the overseer on the cloud box. The Mac runs it through `handoff setup`, which
# copies this folder to ~/cloud-handoff and passes:
#   HANDOFF_MAC_HOME         the Mac's home dir: folders keep their Mac paths on the box
#   HANDOFF_CANVAS_SHIM_DIR  the Mac's nodeterm canvas-control dir (gets the stand-in shim)
set -eu
: "${HANDOFF_MAC_HOME:?run this through handoff setup on the Mac}"
: "${HANDOFF_CANVAS_SHIM_DIR:?run this through handoff setup on the Mac}"
APP="$HOME/cloud-handoff"
ST="$HOME/.cloud-handoff"
mkdir -p "$ST" "$APP/site"
chmod 700 "$ST"

# 1. Claude hooks for handed-off sessions (merged into ~/.claude/settings.json, idempotent)
python3 - "$APP/hook.py" <<'EOF'
import json, os, sys
hook = sys.argv[1]
p = os.path.expanduser('~/.claude/settings.json')
s = json.load(open(p)) if os.path.exists(p) else {}
cmd = f'python3 {hook}'
want = {'PermissionRequest': 900, 'PermissionDenied': 10, 'StopFailure': 10, 'Notification': 10, 'Stop': 10}
hooks = s.setdefault('hooks', {})
for ev, timeout in want.items():
    groups = hooks.setdefault(ev, [])
    groups[:] = [g for g in groups if not any(h.get('command') == cmd for h in g.get('hooks', []))]
    groups.append({'hooks': [{'type': 'command', 'command': cmd, 'timeout': timeout}]})
tmp = p + '.handoff-tmp'
json.dump(s, open(tmp, 'w'), indent=2)
os.replace(tmp, p)
print('hooks installed for', ', '.join(want))
EOF

# 1a. the Mac's home path, owned by this user: repos and conversations are copied to the same
# absolute paths, so the agents' paths mean the same thing on both machines
if [ ! -d "$HANDOFF_MAC_HOME" ] || [ ! -w "$HANDOFF_MAC_HOME" ]; then
  sudo mkdir -p "$HANDOFF_MAC_HOME"
  sudo chown "$(id -un)" "$HANDOFF_MAC_HOME"
  echo "made $HANDOFF_MAC_HOME for the Mac's folders"
fi

# 1b. the nodeterm.sh stand-in at the Mac's shim path (same absolute path on the box)
SHIM_DIR="$HANDOFF_CANVAS_SHIM_DIR"
mkdir -p "$SHIM_DIR"
printf '#!/bin/sh\n# cloud box stand-in for nodeterm canvas control (cloud-handoff)\nexec python3 %s/canvas.py "$@"\n' "$APP" > "$SHIM_DIR/nodeterm.sh"
chmod 755 "$SHIM_DIR/nodeterm.sh"
echo "canvas shim installed at $SHIM_DIR/nodeterm.sh"

# 2. systemd service (restarts on failure and after a reboot)
sudo tee /etc/systemd/system/cloud-handoff-overseer.service >/dev/null <<EOF
[Unit]
Description=cloud-handoff overseer (agents, Telegram, status site)
After=network-online.target

[Service]
User=$(id -un)
WorkingDirectory=$APP
Environment=PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 -u $APP/overseer.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now cloud-handoff-overseer >/dev/null 2>&1
sudo systemctl restart cloud-handoff-overseer
sleep 2
systemctl is-active cloud-handoff-overseer
