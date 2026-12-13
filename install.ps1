# agy-run Windows PowerShell installer
# Supports:
#   irm https://raw.githubusercontent.com/pzpupu/agy-run/main/install.ps1 | iex
#   .\install.ps1 [install|update|status|doctor|uninstall] [options...]
$ErrorActionPreference = 'Stop'

$IsScriptFile = -not [string]::IsNullOrEmpty($PSCommandPath)
$RepoUrl = if ($env:AGY_RUN_REPO) { $env:AGY_RUN_REPO.Trim() } else { 'https://github.com/pzpupu/agy-run.git' }
$RepoRef = if ($env:AGY_RUN_REF) { $env:AGY_RUN_REF.Trim() } else { '' }

if ($RepoUrl.StartsWith('-')) {
  throw "[agy-run] Invalid AGY_RUN_REPO value."
}
if ($RepoRef -and $RepoRef.StartsWith('-')) {
  throw "[agy-run] Invalid AGY_RUN_REF value."
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  throw "[agy-run] Node.js >= 20 is required, but 'node' was not found on PATH."
}

$NodeMajor = [int](& node -p "Number(process.versions.node.split('.')[0])")
if ($NodeMajor -lt 20) {
  $NodeVer = & node -v
  throw "[agy-run] Node.js >= 20 is required (found $NodeVer)."
}

$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { '' }
if ($ScriptDir -and (Test-Path (Join-Path $ScriptDir 'scripts\install.mjs')) -and (Test-Path (Join-Path $ScriptDir 'plugin.json'))) {
  $Installer = Join-Path $ScriptDir 'scripts\install.mjs'
  if ($args.Count -eq 0) {
    & node $Installer install
  } else {
    & node $Installer @args
  }
  $ExitCode = $LASTEXITCODE
  if ($IsScriptFile) {
    exit $ExitCode
  }
  if ($ExitCode -ne 0) {
    throw "[agy-run] Installer exited with code $ExitCode."
  }
  return
}

$GitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $GitCmd) {
  throw "[agy-run] 'git' is required for remote installation."
}

$TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-run-install-" + [System.Guid]::NewGuid().ToString('N'))
$RepoDir = Join-Path $TempRoot 'repo'

try {
  New-Item -ItemType Directory -Path $TempRoot -Force | Out-Null
  Write-Host "[agy-run] Cloning $RepoUrl ..."
  $CloneArgs = @('clone', '--depth', '1', '-c', 'core.autocrlf=false', '-c', 'core.eol=lf')
  if ($RepoRef) {
    $CloneArgs += @('--branch', $RepoRef)
  }
  $CloneArgs += @('--', $RepoUrl, $RepoDir)

  # PowerShell 5.1 treats git's normal stderr progress as terminating under ErrorActionPreference=Stop
  & {
    $ErrorActionPreference = 'Continue'
    & git @CloneArgs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "[agy-run] git clone failed with exit code $LASTEXITCODE."
  }

  $Installer = Join-Path $RepoDir 'scripts\install.mjs'
  if ($args.Count -eq 0) {
    & node $Installer install
  } else {
    & node $Installer @args
  }
  $ExitCode = $LASTEXITCODE
  if ($IsScriptFile) {
    exit $ExitCode
  }
  if ($ExitCode -ne 0) {
    throw "[agy-run] Installer exited with code $ExitCode."
  }
} finally {
  if (Test-Path $TempRoot) {
    Remove-Item -Path $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
