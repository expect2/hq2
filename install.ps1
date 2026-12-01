# hq2 Windows Installer (delegates to WSL2)
# Usage:
#   .\install.ps1
#   irm https://raw.githubusercontent.com/expect2/hq2/main/install.ps1 | iex

$ErrorActionPreference = "Stop"

function Write-Hq2($msg) {
  Write-Host "[hq2] $msg" -ForegroundColor White
}

function Fail-Hq2($msg) {
  Write-Host "[hq2] error: $msg" -ForegroundColor Red
  exit 1
}

if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
  Fail-Hq2 "WSL2 is required to run hq2 on Windows (hq2 uses tmux and POSIX Unix sockets). Install WSL2 with: wsl --install"
}

# Verify at least one WSL distro is initialized
$distros = (& wsl.exe -l -q 2>$null) | Where-Object { $_.Trim() -ne "" }
if (-not $distros) {
  Fail-Hq2 "No WSL distribution found. Run 'wsl --install -d Ubuntu', finish first-time setup, and re-run this script."
}

$repoUrl = if ($env:HQ2_REPO_URL) { $env:HQ2_REPO_URL } else { "https://github.com/expect2/hq2.git" }
$rawInstallUrl = "https://raw.githubusercontent.com/expect2/hq2/main/install.sh"

# If invoked from a local checkout, convert its Windows path into WSL and run ./install.sh
$scriptDir = $PSScriptRoot
if ($scriptDir -and (Test-Path (Join-Path $scriptDir "install.sh")) -and (Test-Path (Join-Path $scriptDir "package.json"))) {
  $wslPath = (& wsl.exe wslpath -a ($scriptDir -replace "\\", "/")).Trim()
  Write-Hq2 "Installing hq2 inside WSL2 from local checkout: $wslPath"
  & wsl.exe bash -lc "cd '$wslPath' && chmod +x ./install.sh && ./install.sh"
} else {
  Write-Hq2 "Installing hq2 inside WSL2 from $repoUrl..."
  & wsl.exe bash -lc "HQ2_REPO_URL='$repoUrl' curl -fsSL '$rawInstallUrl' | bash"
}

if ($LASTEXITCODE -ne 0) {
  Fail-Hq2 "WSL2 installation exited with code $LASTEXITCODE"
}

Write-Hq2 "Installed inside WSL2!"
Write-Hq2 "Launch from PowerShell with: wsl -e bash -lc hq2"
Write-Hq2 "Tip: add a PowerShell alias to your `$PROFILE:"
Write-Host '  function hq2 { wsl -e bash -lc "hq2 $args" }' -ForegroundColor DarkGray
