$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SrcCandidates = @(
  (Join-Path $ScriptDir "extension"),
  (Join-Path (Split-Path -Parent $ScriptDir) "dist")
)

$SrcDir = $null
foreach ($c in $SrcCandidates) {
  if (Test-Path (Join-Path $c "manifest.json")) {
    $SrcDir = (Resolve-Path $c).Path
    break
  }
}

if (-not $SrcDir) {
  Write-Error "Could not find built AlasPDF extension (manifest.json)."
  exit 1
}

$TargetDir = Join-Path $env:LOCALAPPDATA "AlasPDF\extension"
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

# Update files in-place without deleting TargetDir itself so Chrome preserves the extension across updates
robocopy $SrcDir $TargetDir /MIR /NFL /NDL /NJH /NJS /NC /NS | Out-Null
if ($LASTEXITCODE -ge 8) {
  Write-Error "Failed to copy extension files (robocopy exit code $LASTEXITCODE)."
  exit 1
}

try { Set-Clipboard -Value $TargetDir } catch {}

Write-Host "================================================================" -ForegroundColor Cyan
Write-Host "  AlasPDF (based on Paperbat) — Installed Permanently" -ForegroundColor Cyan
Write-Host "================================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "Permanent folder (copied to clipboard):"
Write-Host "  $TargetDir" -ForegroundColor Green
Write-Host ""
Write-Host "One-time setup in Google Chrome:"
Write-Host "  1. Open chrome://extensions and enable 'Developer mode' (top-right)."
Write-Host "  2. Click 'Load unpacked' and paste the path above."
Write-Host "  3. Click 'Details' -> enable 'Allow access to file URLs' (for local PDFs)."
Write-Host "  4. Pin AlasPDF in your Chrome toolbar."
