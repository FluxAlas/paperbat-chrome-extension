#!/usr/bin/env bash
set -euo pipefail

REPO="${ALASPDF_REPO:-FluxAlas/paperbat-chrome-extension}"
INSTALL_BASE="${XDG_DATA_HOME:-$HOME/.local/share}/alaspdf"
TARGET_DIR="$INSTALL_BASE/extension"

FORCE=0
LOCAL_ZIP=""
for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=1 ;;
    -h|--help)
      echo "Usage:"
      echo "  $0                          # Download & install latest GitHub release"
      echo "  $0 --force                  # Reinstall latest release even if same version"
      echo "  $0 /path/to/AlasPDF-*.zip   # Update offline from a downloaded release ZIP"
      exit 0
      ;;
    *) LOCAL_ZIP="$arg" ;;
  esac
done

get_installed_version() {
  local mf="$TARGET_DIR/manifest.json"
  if [ ! -f "$mf" ]; then
    echo "none"
    return
  fi
  local vn
  vn="$(grep -oE '"version_name"[[:space:]]*:[[:space:]]*"[^"]+"' "$mf" | head -n1 | cut -d'"' -f4 || true)"
  if [ -n "$vn" ]; then
    echo "$vn"
  else
    grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$mf" | head -n1 | cut -d'"' -f4 || echo "unknown"
  fi
}

CURRENT_VER="$(get_installed_version)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

install_from_zip() {
  local zip_path="$1"
  if [ ! -f "$zip_path" ]; then
    echo "Error: ZIP file not found: $zip_path" >&2
    exit 1
  fi
  unzip -qo "$zip_path" -d "$TMP_DIR/unpacked"
  local ext_src
  ext_src="$(find "$TMP_DIR/unpacked" -maxdepth 3 -name "manifest.json" -printf '%h\n' 2>/dev/null | head -n1 || true)"
  if [ -z "$ext_src" ]; then
    ext_src="$(dirname "$(find "$TMP_DIR/unpacked" -maxdepth 3 -name "manifest.json" | head -n1)")"
  fi
  if [ -z "$ext_src" ] || [ ! -f "$ext_src/manifest.json" ]; then
    echo "Error: Invalid AlasPDF release ZIP (manifest.json not found)." >&2
    exit 1
  fi

  mkdir -p "$TARGET_DIR"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$ext_src/" "$TARGET_DIR/"
  else
    cp -a "$ext_src/." "$TARGET_DIR/"
  fi
  chmod -R u+rwX,go+rX "$TARGET_DIR"

  # Also refresh helper scripts in $INSTALL_BASE if included in the release bundle
  local bundle_root
  bundle_root="$(dirname "$ext_src")"
  if [ -f "$bundle_root/update-linux.sh" ]; then
    cp "$bundle_root/update-linux.sh" "$INSTALL_BASE/update.sh"
    chmod +x "$INSTALL_BASE/update.sh"
  fi
  if [ -f "$bundle_root/uninstall-linux.sh" ]; then
    cp "$bundle_root/uninstall-linux.sh" "$INSTALL_BASE/uninstall.sh"
    chmod +x "$INSTALL_BASE/uninstall.sh"
  fi
}

if [ -n "$LOCAL_ZIP" ]; then
  echo "Updating AlasPDF from local archive: $LOCAL_ZIP"
  install_from_zip "$LOCAL_ZIP"
else
  echo "Checking latest release of $REPO (installed: $CURRENT_VER)..."
  LATEST_TAG=""
  ZIP_URL=""
  SUMS_URL=""

  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    LATEST_TAG="$(gh release list --repo "$REPO" --limit 1 --json tagName --jq '.[0].tagName' 2>/dev/null || true)"
    if [ -n "$LATEST_TAG" ]; then
      if [ "$FORCE" -eq 0 ] && [ "v$CURRENT_VER" = "$LATEST_TAG" -o "$CURRENT_VER" = "$LATEST_TAG" ]; then
        echo "AlasPDF is already up to date ($LATEST_TAG). Use --force to reinstall."
        exit 0
      fi
      echo "Downloading $LATEST_TAG via GitHub CLI..."
      gh release download "$LATEST_TAG" --repo "$REPO" --dir "$TMP_DIR" --pattern "AlasPDF-*-chrome.zip" --pattern "SHA256SUMS.txt"
    fi
  fi

  if [ -z "$LATEST_TAG" ]; then
    AUTH_ARGS=()
    if [ -n "${GITHUB_TOKEN:-}" ]; then
      AUTH_ARGS=(-H "Authorization: Bearer $GITHUB_TOKEN")
    fi
    JSON="$(curl -fsSL "${AUTH_ARGS[@]}" -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/releases?per_page=5" 2>/dev/null || true)"
    if [ -z "$JSON" ] || echo "$JSON" | grep -q '"Not Found"'; then
      echo "Could not fetch releases automatically (repository may be private or you are offline)." >&2
      echo "Pass a downloaded release ZIP instead:" >&2
      echo "  $0 /path/to/AlasPDF-vX.Y.Z-chrome.zip" >&2
      exit 1
    fi
    eval "$(python3 -c '
import json, sys
rels = [r for r in json.loads(sys.stdin.read()) if not r.get("draft")]
if not rels:
    sys.exit(1)
rel = rels[0]
tag = rel["tag_name"]
zip_u = sums_u = ""
for a in rel.get("assets", []):
    if a["name"].endswith("-chrome.zip"):
        zip_u = a["browser_download_url"]
    elif a["name"] == "SHA256SUMS.txt":
        sums_u = a["browser_download_url"]
print(f"LATEST_TAG={tag!r}")
print(f"ZIP_URL={zip_u!r}")
print(f"SUMS_URL={sums_u!r}")
' <<< "$JSON")"

    if [ "$FORCE" -eq 0 ] && [ "v$CURRENT_VER" = "$LATEST_TAG" -o "$CURRENT_VER" = "$LATEST_TAG" ]; then
      echo "AlasPDF is already up to date ($LATEST_TAG). Use --force to reinstall."
      exit 0
    fi
    if [ -z "$ZIP_URL" ]; then
      echo "Error: Release $LATEST_TAG has no *-chrome.zip asset." >&2
      exit 1
    fi
    ZIP_NAME="$(basename "$ZIP_URL")"
    echo "Downloading $ZIP_NAME ($LATEST_TAG)..."
    curl -fsSL "${AUTH_ARGS[@]}" -o "$TMP_DIR/$ZIP_NAME" "$ZIP_URL"
    if [ -n "$SUMS_URL" ]; then
      curl -fsSL "${AUTH_ARGS[@]}" -o "$TMP_DIR/SHA256SUMS.txt" "$SUMS_URL" || true
    fi
  fi

  ZIP_FILE="$(find "$TMP_DIR" -maxdepth 1 -name "AlasPDF-*-chrome.zip" | head -n1)"
  if [ -f "$TMP_DIR/SHA256SUMS.txt" ] && command -v sha256sum >/dev/null 2>&1; then
    echo "Verifying SHA-256 checksum..."
    (cd "$TMP_DIR" && grep "$(basename "$ZIP_FILE")" SHA256SUMS.txt | sha256sum -c -)
  fi

  install_from_zip "$ZIP_FILE"
fi

NEW_VER="$(get_installed_version)"
echo ""
echo "================================================================"
echo "  AlasPDF updated in-place: $CURRENT_VER -> $NEW_VER"
echo "================================================================"
echo "Folder: $TARGET_DIR"
echo "All settings & preferences are preserved."
echo "Final step: Open chrome://extensions and click Reload (↻) on AlasPDF (or restart Chrome)."
