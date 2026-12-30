#!/bin/sh
# Swift RMM agent installer for Linux (systemd): installs and starts a system service.
# Usage: sudo ./scripts/install-agent.sh "ws://console-host:8787/ws" "OFFICE-PC" [node-path]
set -eu
SERVER="${1:-}"
NAME="${2:-$(hostname)}"
NODE_BIN="${3:-$(command -v node || true)}"
UNIT=/etc/systemd/system/swift-rmm-agent.service
AGENT="$(cd "$(dirname "$0")/.." && pwd)/agent/agent.js"

if [ -z "$SERVER" ]; then
  echo "Usage: sudo $0 ws://console-host:8787/ws [node-name] [node-path]" >&2
  exit 2
fi
if [ -z "$NODE_BIN" ]; then
  echo "node not found on PATH; pass the node binary path as the third argument" >&2
  exit 1
fi

cat > "$UNIT" <<EOF
[Unit]
Description=Swift RMM agent ($NAME)
After=network-online.target graphical.target
Wants=network-online.target

[Service]
Environment=SWIFT_RMM_SERVICE=1
ExecStart=$NODE_BIN $AGENT --server $SERVER --name $NAME --auto-update on
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now swift-rmm-agent.service
echo "Installed and started swift-rmm-agent.service ($NAME)."
echo "Logs: journalctl -u swift-rmm-agent -f"
