#!/usr/bin/env bash
# Swift RMM hub - always-on VPS install + Cloudflare Tunnel (one run, survives reboots).
#
# On the VPS (as root):
#   curl -fsSL https://YOUR-HUB/scripts/deploy-vps.sh | sudo bash -s -- \
#     --from https://YOUR-HUB --secret YOUR_SECRET \
#     --domain hub.yourdomain.com --tunnel-token CLOUDFLARE_TUNNEL_TOKEN
#
# Flags:
#   --from URL          existing hub to copy the program from (GET /api/update/bundle?scope=full)
#   --hub-file PATH|URL single-file Swift-RMM.cjs to install instead of --from
#   --secret TOKEN      hub access token (generated if omitted)
#   --source-token T    token used to read --from (default: same as --secret)
#   --domain HOST       public hostname (e.g. hub.yourdomain.com) -> --public-url https://HOST
#   --tunnel-token T    Cloudflare Tunnel token (Zero Trust -> Networks -> Tunnels -> Create)
#   --port N            local port on 127.0.0.1 (default 8788)
#   --dir PATH          install folder (default /opt/swift-rmm)
#   --no-tunnel         install the hub only, skip cloudflared
set -euo pipefail

DOMAIN=""; TUNNEL_TOKEN=""; FROM=""; HUB_FILE=""; SECRET=""; SOURCE_TOKEN=""; PORT=8788; DIR=/opt/swift-rmm; TUNNEL=1
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --tunnel-token) TUNNEL_TOKEN="${2:-}"; shift 2 ;;
    --from) FROM="${2:-}"; shift 2 ;;
    --hub-file) HUB_FILE="${2:-}"; shift 2 ;;
    --secret) SECRET="${2:-}"; shift 2 ;;
    --source-token) SOURCE_TOKEN="${2:-}"; shift 2 ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --dir) DIR="${2:-}"; shift 2 ;;
    --no-tunnel) TUNNEL=0; shift ;;
    -h|--help) sed -n '2,19p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '[swift-rmm] %s\n' "$*"; }

if [ "$(id -u)" != "0" ]; then echo "Run as root: sudo bash deploy-vps.sh ..." >&2; exit 1; fi
if [ -z "$FROM" ] && [ -z "$HUB_FILE" ]; then
  echo "Pass --from https://YOUR-HUB (existing hub) or --hub-file <path-or-url>" >&2; exit 2
fi
if [ -z "$SECRET" ]; then
  SECRET="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-16)"
  say "generated access token: $SECRET"
fi
[ -n "$SOURCE_TOKEN" ] || SOURCE_TOKEN="$SECRET"

# 1. Node.js 22+
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)" -lt 22 ]; then
  say "installing Node.js 22 ..."
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    dnf install -y nodejs
  else
    echo "No apt-get/dnf found - install Node.js 22 manually, then re-run." >&2; exit 1
  fi
fi
say "node $(node -v)"

# 2. Hub files
mkdir -p "$DIR/data"
if [ -n "$HUB_FILE" ]; then
  if [ -f "$HUB_FILE" ]; then cp "$HUB_FILE" "$DIR/Swift-RMM.cjs"; else curl -fsSL "$HUB_FILE" -o "$DIR/Swift-RMM.cjs"; fi
  ENTRY="$DIR/Swift-RMM.cjs"
else
  say "copying hub files from $FROM ..."
  FROM="$FROM" TOKEN="$SOURCE_TOKEN" DIR="$DIR" node -e '
    const fs = require("node:fs"), path = require("node:path");
    const from = String(process.env.FROM || "").replace(/\/+$/, "");
    const url = from + "/api/update/bundle?scope=full&token=" + encodeURIComponent(process.env.TOKEN || "");
    (async () => {
      const r = await fetch(url);
      if (!r.ok) throw new Error("bundle download failed: HTTP " + r.status + " (check --source-token)");
      const b = await r.json();
      if (!b || !Array.isArray(b.files) || !b.files.length) throw new Error("empty bundle");
      const root = path.resolve(process.env.DIR);
      let n = 0;
      for (const f of b.files) {
        const p = path.resolve(root, f.path);
        if (!p.startsWith(root + path.sep)) continue;
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, Buffer.from(f.dataB64, "base64"));
        n++;
      }
      console.log("[swift-rmm] wrote " + n + " files (version " + (b.version || "?") + ")");
    })().catch((e) => { console.error("[swift-rmm] " + e.message); process.exit(1); });
  '
  ENTRY="$DIR/server.js"
fi
[ -f "$ENTRY" ] || { echo "hub entry not found: $ENTRY" >&2; exit 1; }

# 3. Hub service (systemd): starts on boot, restarts on any crash, loopback-only.
NODE_BIN="$(command -v node)"
SAFE_SECRET="${SECRET//%/%%}"
SAFE_ENTRY="${ENTRY//%/%%}"
SAFE_DIR="${DIR//%/%%}"
PUBLIC_ARGS=""
if [ -n "$DOMAIN" ]; then
  SAFE_DOMAIN="${DOMAIN//%/%%}"
  PUBLIC_ARGS="--public-url https://$SAFE_DOMAIN --trust-proxy"
fi
cat > /etc/systemd/system/swift-rmm.service <<UNIT
[Unit]
Description=Swift RMM Hub (always-on)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$SAFE_DIR
ExecStart=$NODE_BIN "$SAFE_ENTRY" --port $PORT --host 127.0.0.1 --token "$SAFE_SECRET" $PUBLIC_ARGS
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable swift-rmm >/dev/null 2>&1 || true
systemctl restart swift-rmm
say "hub service: swift-rmm (Restart=always, starts on boot, port $PORT on 127.0.0.1)"

# 4. Cloudflare Tunnel as its own service
if [ "$TUNNEL" = "1" ] && [ -n "$TUNNEL_TOKEN" ]; then
  if ! command -v cloudflared >/dev/null 2>&1; then
    case "$(uname -m)" in
      x86_64|amd64) CFARCH=amd64 ;;
      aarch64|arm64) CFARCH=arm64 ;;
      armv7l|armhf) CFARCH=arm ;;
      *) echo "unsupported CPU arch $(uname -m) for cloudflared" >&2; exit 1 ;;
    esac
    say "installing cloudflared ($CFARCH) ..."
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$CFARCH" -o /usr/local/bin/cloudflared
    chmod +x /usr/local/bin/cloudflared
  fi
  CF_BIN="$(command -v cloudflared)"
  SAFE_TT="${TUNNEL_TOKEN//%/%%}"
  cat > /etc/systemd/system/cloudflared-swift-rmm.service <<UNIT
[Unit]
Description=Cloudflare Tunnel for Swift RMM Hub
After=network-online.target swift-rmm.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=$CF_BIN --no-autoupdate tunnel run --token "$SAFE_TT"
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable cloudflared-swift-rmm >/dev/null 2>&1 || true
  systemctl restart cloudflared-swift-rmm
  say "tunnel service: cloudflared-swift-rmm (Restart=always, starts on boot)"
fi

# 5. Wait for health, then print the links
OK=0
for i in $(seq 1 20); do
  if node -e 'fetch("http://127.0.0.1:" + process.argv[1] + "/api/health?token=" + encodeURIComponent(process.argv[2])).then((r) => r.json()).then((j) => { if (!j.ok) process.exit(1); console.log("[swift-rmm] health: version " + j.version + ", auth " + j.auth); }).catch(() => process.exit(1));' "$PORT" "$SECRET"; then OK=1; break; fi
  sleep 1
done
if [ "$OK" != "1" ]; then
  echo "[swift-rmm] hub did not answer yet - check: journalctl -u swift-rmm -n 40 --no-pager" >&2
  exit 1
fi

HOSTSHOW="${DOMAIN:-<the hostname you set on the Cloudflare tunnel>}"
echo
echo "Hub is running as a service (survives reboot and crash):"
echo "  Open console : https://$HOSTSHOW/?token=$SECRET"
echo "  Remote join  : https://$HOSTSHOW/join?token=$SECRET"
echo "  Logs         : journalctl -u swift-rmm -f"
echo "  Restart      : systemctl restart swift-rmm"
if [ "$TUNNEL" = "1" ] && [ -n "$TUNNEL_TOKEN" ]; then
  echo "  Tunnel       : cloudflared-swift-rmm  (set its public hostname -> http://localhost:$PORT in Cloudflare)"
fi
