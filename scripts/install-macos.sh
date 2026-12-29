#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_BASE="$HOME/Library/Application Support/AlasPDF"
TARGET_DIR="$INSTALL_BASE/extension"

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

if [ -f "$SCRIPT_DIR/update-macos.sh" ]; then
  cp "$SCRIPT_DIR/update-macos.sh" "$INSTALL_BASE/update.sh"
  chmod +x "$INSTALL_BASE/update.sh"
fi

echo "AlasPDF installed permanently to:"
echo "  $TARGET_DIR"
echo "Updater saved to:"
echo "  $INSTALL_BASE/update.sh"
echo ""
echo "One-time setup in Google Chrome:"
echo "  1. Open chrome://extensions and enable 'Developer mode'."
echo "  2. Click 'Load unpacked' and select: $TARGET_DIR"
echo "  3. Click 'Details' -> enable 'Allow access to file URLs'."
echo ""
echo "Future updates: run \"$INSTALL_BASE/update.sh\" (or pass a release ZIP) and click Reload (↻)."
