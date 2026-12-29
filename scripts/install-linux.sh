#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_BASE="${XDG_DATA_HOME:-$HOME/.local/share}/alaspdf"
TARGET_DIR="$INSTALL_BASE/extension"

# Support both the standalone release zip (./extension) and the source repo (../dist)
if [ -f "$SCRIPT_DIR/extension/manifest.json" ]; then
  SRC_DIR="$SCRIPT_DIR/extension"
elif [ -f "$SCRIPT_DIR/../dist/manifest.json" ]; then
  SRC_DIR="$(cd "$SCRIPT_DIR/../dist" && pwd)"
else
  echo "Error: Could not find built AlasPDF extension (manifest.json)." >&2
  echo "If running from source, run 'npm run build' first." >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"

# Update files in-place without deleting TARGET_DIR itself so Chrome keeps the extension
# across updates and restarts without losing its directory handle.
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "$SRC_DIR/" "$TARGET_DIR/"
else
  cp -a "$SRC_DIR/." "$TARGET_DIR/"
fi

chmod -R u+rwX,go+rX "$TARGET_DIR"

VERSION="$(grep -oE '"version_name"[[:space:]]*:[[:space:]]*"[^"]+"' "$TARGET_DIR/manifest.json" | head -n1 | cut -d'"' -f4 || true)"
if [ -z "$VERSION" ]; then
  VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$TARGET_DIR/manifest.json" | head -n1 | cut -d'"' -f4 || echo "unknown")"
fi

echo "================================================================"
echo "  AlasPDF (based on Paperbat) $VERSION — Installed Permanently"
echo "================================================================"
echo ""
echo "Permanent folder:  $TARGET_DIR"
echo "Fixed Extension ID: afolfnaahenmljpglmaobbagpopjdded"
echo ""
echo "Next steps in Google Chrome (one-time setup):"
echo "  1. Open: chrome://extensions"
echo "  2. Enable 'Developer mode' (top-right)."
echo "  3. If an older duplicate Paperbat/AlasPDF card exists (pointing to dist/), click 'Remove' on it first."
echo "  4. Click 'Load unpacked' and select:"
echo "       $TARGET_DIR"
echo "  5. Click 'Details' -> enable 'Allow access to file URLs' (to open local PDFs)."
echo "  6. Pin AlasPDF in the toolbar — it will stay installed across Chrome restarts."
echo ""
echo "To update to a newer version later: simply re-run this script and click Reload (↻) in chrome://extensions."
