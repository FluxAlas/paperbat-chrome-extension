#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEY_FILE="$ROOT/src/extension-key.json"
HOST_SCRIPT="$ROOT/native-host/paperbat_host.py"
DEST_DIR="$HOME/.config/google-chrome/NativeMessagingHosts"
DEST_FILE="$DEST_DIR/com.paperbat.host.json"

if [[ ! -f "$KEY_FILE" ]]; then
  echo "ERROR: $KEY_FILE not found. Run 'npm run generate-key' first." >&2
  exit 1
fi

EXT_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).extensionId)" "$KEY_FILE")"

chmod +x "$HOST_SCRIPT"
mkdir -p "$DEST_DIR"

cat > "$DEST_FILE" <<EOF
{
  "name": "com.paperbat.host",
  "description": "Paperbat Studio Native Messaging Host for Google Chrome",
  "path": "$HOST_SCRIPT",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF

echo "Registered Native Messaging host at: $DEST_FILE"
echo "Allowed origin: chrome-extension://$EXT_ID/"
