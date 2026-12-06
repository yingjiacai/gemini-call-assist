[CmdletBinding()]
param(
  [switch]$Watch,
  [int]$DurationSec = 60,
  [int]$MaxDepth = 8,
  [string]$OutFile = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$repoRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutFile)) {
  $OutFile = Join-Path $repoRoot 'runtime\phonelink-uia-dump.txt'
}

$audioBridgeDir = Join-Path $repoRoot 'runtime\bin\audio-bridge'
$audioBridgeExe = Join-Path $audioBridgeDir 'AudioBridge.exe'
$srcDir = Join-Path $repoRoot 'tools\audio-bridge'
$csproj = Join-Path $srcDir 'AudioBridge.csproj'

$needsBuild = -not (Test-Path $audioBridgeExe)
if (-not $needsBuild) {
  $exeTime = (Get-Item $audioBridgeExe).LastWriteTimeUtc
  $srcFiles = Get-ChildItem -Path $srcDir -File | Where-Object { $_.Extension -in '.cs', '.csproj' }
  foreach ($f in $srcFiles) {
    if ($f.LastWriteTimeUtc -gt $exeTime) {
      $needsBuild = $true
      break
    }
  }
}

if ($needsBuild) {
  Write-Host "🔨 正在编译 UIA3 原生探查组件 (AudioBridge.exe)..." -ForegroundColor Cyan
  & dotnet build $csproj -c Release -o $audioBridgeDir --nologo
  if ($LASTEXITCODE -ne 0) {
    throw "dotnet build 失败 (exit=$LASTEXITCODE)"
  }
}

$bridgeArgs = @('uia-inspect', '--max-depth', "$MaxDepth", '--out', $OutFile)
if ($Watch) {
  $bridgeArgs += @('--watch', '--duration', "$DurationSec")
}

& $audioBridgeExe @bridgeArgs
exit $LASTEXITCODE
