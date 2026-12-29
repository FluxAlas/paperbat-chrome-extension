param(
  [string]$ZipPath = "",
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$Repo = if ($env:ALASPDF_REPO) { $env:ALASPDF_REPO } else { "FluxAlas/paperbat-chrome-extension" }
$InstallBase = Join-Path $env:LOCALAPPDATA "AlasPDF"
$TargetDir = Join-Path $InstallBase "extension"

function Get-InstalledVersion {
  $mf = Join-Path $TargetDir "manifest.json"
  if (-not (Test-Path $mf)) { return "none" }
  $json = Get-Content $mf -Raw | ConvertFrom-Json
  if ($json.version_name) { return $json.version_name }
  return $json.version
}

$CurrentVer = Get-InstalledVersion
$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("alaspdf-update-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

try {
  $ArchiveToInstall = $ZipPath
  if (-not $ArchiveToInstall) {
    $Headers = @{ Accept = "application/vnd.github+json"; "User-Agent" = "AlasPDF-Updater" }
    if ($env:GITHUB_TOKEN) { $Headers["Authorization"] = "Bearer $($env:GITHUB_TOKEN)" }
    try {
      $Releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=5" -Headers $Headers
    } catch {
      Write-Error "Could not fetch releases automatically (private repo or offline). Pass a downloaded ZIP: .\update.ps1 -ZipPath C:\path\to\AlasPDF-vX.Y.Z-chrome.zip"
      exit 1
    }
    $Latest = $Releases | Where-Object { -not $_.draft } | Select-Object -First 1
    if (-not $Latest) { throw "No published releases found." }
    $Tag = $Latest.tag_name
    if (-not $Force -and ($Tag -eq "v$CurrentVer" -or $Tag -eq $CurrentVer)) {
      Write-Host "AlasPDF is already up to date ($Tag). Pass -Force to reinstall." -ForegroundColor Green
      exit 0
    }
    $ZipAsset = $Latest.assets | Where-Object { $_.name -like "*-chrome.zip" } | Select-Object -First 1
    $SumAsset = $Latest.assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1
    if (-not $ZipAsset) { throw "Release $Tag does not include a *-chrome.zip asset." }

    $ArchiveToInstall = Join-Path $TmpDir $ZipAsset.name
    Write-Host "Downloading $($ZipAsset.name) ($Tag)..."
    Invoke-WebRequest -Uri $ZipAsset.browser_download_url -Headers $Headers -OutFile $ArchiveToInstall

    if ($SumAsset) {
      $SumsFile = Join-Path $TmpDir "SHA256SUMS.txt"
      Invoke-WebRequest -Uri $SumAsset.browser_download_url -Headers $Headers -OutFile $SumsFile
      $Expected = (Get-Content $SumsFile | Where-Object { $_ -match [regex]::Escape($ZipAsset.name) } | Select-Object -First 1) -split '\s+' | Select-Object -First 1
      $Actual = (Get-FileHash -Path $ArchiveToInstall -Algorithm SHA256).Hash.ToLower()
      if ($Expected -and $Actual -ne $Expected.ToLower()) {
        throw "SHA-256 verification failed! Expected $Expected, got $Actual"
      }
      Write-Host "SHA-256 verified." -ForegroundColor Green
    }
  }

  $ExtractDir = Join-Path $TmpDir "unpacked"
  Expand-Archive -Path $ArchiveToInstall -DestinationPath $ExtractDir -Force
  $ManifestFile = Get-ChildItem -Path $ExtractDir -Filter "manifest.json" -Recurse | Select-Object -First 1
  if (-not $ManifestFile) { throw "Invalid AlasPDF ZIP (manifest.json not found)." }
  $ExtSrc = $ManifestFile.Directory.FullName

  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  robocopy $ExtSrc $TargetDir /MIR /NFL /NDL /NJH /NJS /NC /NS | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

  $BundleRoot = Split-Path -Parent $ExtSrc
  $UpdaterSrc = Join-Path $BundleRoot "update-windows.ps1"
  if (Test-Path $UpdaterSrc) {
    Copy-Item $UpdaterSrc (Join-Path $InstallBase "update.ps1") -Force
  }

  $NewVer = Get-InstalledVersion
  Write-Host ""
  Write-Host "AlasPDF updated in-place: $CurrentVer -> $NewVer" -ForegroundColor Cyan
  Write-Host "All settings are preserved. Open chrome://extensions and click Reload (↻) on AlasPDF." -ForegroundColor Green
} finally {
  Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
