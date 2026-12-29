#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="$HOME/Library/Application Support/AlasPDF/extension"

if [ -f "$SCRIPT_DIR/extension/manifest.json" ]; then
  SRC_DIR="$SCRIPT_DIR/extension"
elif [ -f "$SCRIPT_DIR/../dist/manifest.json" ]; then
  SRC_DIR="$(cd "$SCRIPT_DIR/../dist" && pwd)"
else
  echo "Error: Could not find built AlasPDF extension (manifest.json)." >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "$SRC_DIR/" "$TARGET_DIR/"
else
  cp -a "$SRC_DIR/." "$TARGET_DIR/"
fi

echo "AlasPDF installed permanently to:"
echo "  $TARGET_DIR"
echo ""
echo "One-time setup in Google Chrome:"
echo "  1. Open chrome://extensions and enable 'Developer mode'."
echo "  2. Click 'Load unpacked' and select: $TARGET_DIR"
echo "  3. Click 'Details' -> enable 'Allow access to file URLs'."
