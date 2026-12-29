#!/usr/bin/env bash
set -euo pipefail

REPO="${ALASPDF_REPO:-FluxAlas/paperbat-chrome-extension}"
INSTALL_BASE="$HOME/Library/Application Support/AlasPDF"
TARGET_DIR="$INSTALL_BASE/extension"

FORCE=0
LOCAL_ZIP=""
for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=1 ;;
    -h|--help)
      echo "Usage:"
      echo "  $0                          # Download & install latest GitHub release"
      echo "  $0 /path/to/AlasPDF-*.zip   # Update offline from a downloaded release ZIP"
      exit 0
      ;;
    *) LOCAL_ZIP="$arg" ;;
  esac
done

get_installed_version() {
  local mf="$TARGET_DIR/manifest.json"
  if [ ! -f "$mf" ]; then echo "none"; return; fi
  local vn
  vn="$(grep -oE '"version_name"[[:space:]]*:[[:space:]]*"[^"]+"' "$mf" | head -n1 | cut -d'"' -f4 || true)"
  if [ -n "$vn" ]; then echo "$vn"; else grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$mf" | head -n1 | cut -d'"' -f4 || echo "unknown"; fi
}

CURRENT_VER="$(get_installed_version)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

install_from_zip() {
  local zip_path="$1"
  unzip -qo "$zip_path" -d "$TMP_DIR/unpacked"
  local mf
  mf="$(find "$TMP_DIR/unpacked" -maxdepth 3 -name "manifest.json" | head -n1)"
  if [ -z "$mf" ]; then
    echo "Error: Invalid AlasPDF release ZIP (manifest.json not found)." >&2
    exit 1
  fi
  local ext_src
  ext_src="$(dirname "$mf")"
  mkdir -p "$TARGET_DIR"
  rsync -a --delete "$ext_src/" "$TARGET_DIR/"
  local bundle_root
  bundle_root="$(dirname "$ext_src")"
  if [ -f "$bundle_root/update-macos.sh" ]; then
    cp "$bundle_root/update-macos.sh" "$INSTALL_BASE/update.sh"
    chmod +x "$INSTALL_BASE/update.sh"
  fi
}

if [ -n "$LOCAL_ZIP" ]; then
  install_from_zip "$LOCAL_ZIP"
else
  AUTH_ARGS=()
  [ -n "${GITHUB_TOKEN:-}" ] && AUTH_ARGS=(-H "Authorization: Bearer $GITHUB_TOKEN")
  JSON="$(curl -fsSL "${AUTH_ARGS[@]}" -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/releases?per_page=5" 2>/dev/null || true)"
  if [ -z "$JSON" ] || echo "$JSON" | grep -q '"Not Found"'; then
    echo "Could not fetch releases automatically (private repo or offline)." >&2
    echo "Run with a downloaded ZIP instead: $0 ~/Downloads/AlasPDF-vX.Y.Z-chrome.zip" >&2
    exit 1
  fi
  eval "$(python3 -c '
import json, sys
rels = [r for r in json.loads(sys.stdin.read()) if not r.get("draft")]
rel = rels[0]
zip_u = sums_u = ""
for a in rel.get("assets", []):
    if a["name"].endswith("-chrome.zip"): zip_u = a["browser_download_url"]
    elif a["name"] == "SHA256SUMS.txt": sums_u = a["browser_download_url"]
print(f"LATEST_TAG={rel[\"tag_name\"]!r}")
print(f"ZIP_URL={zip_u!r}")
print(f"SUMS_URL={sums_u!r}")
' <<< "$JSON")"
  if [ "$FORCE" -eq 0 ] && [ "v$CURRENT_VER" = "$LATEST_TAG" -o "$CURRENT_VER" = "$LATEST_TAG" ]; then
    echo "AlasPDF is already up to date ($LATEST_TAG)."
    exit 0
  fi
  ZIP_NAME="$(basename "$ZIP_URL")"
  curl -fsSL "${AUTH_ARGS[@]}" -o "$TMP_DIR/$ZIP_NAME" "$ZIP_URL"
  if [ -n "$SUMS_URL" ]; then
    curl -fsSL "${AUTH_ARGS[@]}" -o "$TMP_DIR/SHA256SUMS.txt" "$SUMS_URL" || true
    if [ -f "$TMP_DIR/SHA256SUMS.txt" ]; then
      (cd "$TMP_DIR" && grep "$ZIP_NAME" SHA256SUMS.txt | shasum -a 256 -c -)
    fi
  fi
  install_from_zip "$TMP_DIR/$ZIP_NAME"
fi

NEW_VER="$(get_installed_version)"
echo "AlasPDF updated in-place: $CURRENT_VER -> $NEW_VER"
echo "Open chrome://extensions and click Reload (↻) on AlasPDF (or restart Chrome)."
