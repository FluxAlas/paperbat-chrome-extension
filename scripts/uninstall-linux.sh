#!/usr/bin/env bash
set -euo pipefail

INSTALL_BASE="${XDG_DATA_HOME:-$HOME/.local/share}/alaspdf"

if [ -d "$INSTALL_BASE" ]; then
  rm -rf "$INSTALL_BASE"
  echo "Removed permanent installation directory: $INSTALL_BASE"
else
  echo "Nothing to remove at: $INSTALL_BASE"
fi

echo "Open chrome://extensions in Google Chrome and click 'Remove' on AlasPDF (based on Paperbat) if still listed."
