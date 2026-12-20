[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$repoRoot = Split-Path -Parent $PSScriptRoot
$audioBridgeExe = Join-Path $repoRoot 'runtime\bin\audio-bridge\AudioBridge.exe'
$audioBridgeCsproj = Join-Path $repoRoot 'tools\audio-bridge\AudioBridge.csproj'
$greetingWav = Join-Path $repoRoot 'runtime\greeting.wav'
$greetingMeta = Join-Path $repoRoot 'runtime\greeting.meta.json'

function Write-Section([string]$Title) {
  Write-Host ""
  Write-Host "=== $Title ===" -ForegroundColor Cyan
}

function Write-Check([string]$Status, [string]$Label, [string]$Detail) {
  $color = switch ($Status) {
    'OK'   { 'Green' }
    'WARN' { 'Yellow' }
    'FAIL' { 'Red' }
    default { 'Gray' }
  }
  Write-Host ("[{0,-4}] {1}: {2}" -f $Status, $Label, $Detail) -ForegroundColor $color
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  gemini-call-assist 环境基线与 Phase 3 联调自检" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

# 1. Core toolchain
Write-Section "1. 核心运行环境 (Node / .NET / agy)"
$os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
if ($os) {
  Write-Check 'OK' '操作系统' "$($os.Caption) (Build $($os.BuildNumber))"
}

$nodeVer = (& node -v 2>$null)
if ($nodeVer) {
  $major = [int]($nodeVer.TrimStart('v').Split('.')[0])
  if ($major -ge 24) {
    Write-Check 'OK' 'Node.js' "$nodeVer (满足 >=24)"
  } else {
    Write-Check 'FAIL' 'Node.js' "$nodeVer (需要 >=24.0.0)"
  }
} else {
  Write-Check 'FAIL' 'Node.js' '未找到 node 命令'
}

$dotnetVer = (& dotnet --version 2>$null)
if ($dotnetVer) {
  Write-Check 'OK' '.NET SDK' $dotnetVer
} else {
  Write-Check 'WARN' '.NET SDK' '未找到 dotnet（若需重新编译 AudioBridge 需要安装）'
}

$agyPath = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
if (Test-Path $agyPath) {
  $agyVer = (& $agyPath --version 2>$null)
  Write-Check 'OK' 'Antigravity CLI' "$agyVer ($agyPath)"
} else {
  Write-Check 'FAIL' 'Antigravity CLI' "未找到 $agyPath"
}

if (-not (Test-Path $audioBridgeExe) -and $dotnetVer) {
  Write-Host "  -> 正在编译 AudioBridge.exe..." -ForegroundColor DarkGray
  & dotnet build $audioBridgeCsproj -c Release -o (Split-Path -Parent $audioBridgeExe) --nologo | Out-Null
}
if (Test-Path $audioBridgeExe) {
  Write-Check 'OK' 'AudioBridge.exe' $audioBridgeExe
} else {
  Write-Check 'FAIL' 'AudioBridge.exe' '尚未构建且编译失败'
}

# 2. Bluetooth & Phone Link
Write-Section "2. 蓝牙音频网关与 Phone Link (Phase 3 硬件链路)"
$btag = Get-Service -Name 'BTAGService' -ErrorAction SilentlyContinue
if ($btag -and $btag.Status -eq 'Running') {
  Write-Check 'OK' '蓝牙音频网关 (BTAGService)' 'Running'
} elseif ($btag) {
  Write-Check 'WARN' '蓝牙音频网关 (BTAGService)' "当前状态: $($btag.Status)（建议设为自动启动）"
} else {
  Write-Check 'FAIL' '蓝牙音频网关 (BTAGService)' '未找到该系统服务'
}

$btDevices = Get-PnpDevice -Class Bluetooth -Status OK -ErrorAction SilentlyContinue |
  Where-Object { $_.FriendlyName -notmatch 'Enumerator|Protocol|RFCOMM|Service|Avrcp|Generic' }
if ($btDevices) {
  $names = ($btDevices | Select-Object -ExpandProperty FriendlyName) -join '; '
  Write-Check 'OK' '蓝牙硬件/已连接设备' $names
} else {
  Write-Check 'WARN' '蓝牙硬件/已连接设备' '未检测到活跃蓝牙设备（请确认已插主板天线并开启蓝牙）'
}

$phoneLinkPkg = Get-AppxPackage -Name 'Microsoft.YourPhone' -ErrorAction SilentlyContinue
if ($phoneLinkPkg) {
  Write-Check 'OK' '手机连接 (Phone Link)' "已安装 v$($phoneLinkPkg.Version)"
} else {
  Write-Check 'FAIL' '手机连接 (Phone Link)' '未安装 Microsoft.YourPhone'
}

$phoneProc = Get-Process -Name 'PhoneExperienceHost' -ErrorAction SilentlyContinue
if ($phoneProc) {
  Write-Check 'OK' 'Phone Link 进程' "运行中 (PID: $(($phoneProc.Id) -join ', '))"
} else {
  Write-Check 'WARN' 'Phone Link 进程' '当前未运行（Phase 3 联调前请先打开「手机连接」应用并完成蓝牙配对）'
}

# 3. Built-in WASAPI AudioEngine & Virtual Audio Endpoints
Write-Section "3. 内置 WASAPI 音频引擎与虚拟声卡端点检查"
if (Test-Path $audioBridgeExe) {
  $playbackOut = (& $audioBridgeExe list-devices 2>$null)
  $captureOut = (& $audioBridgeExe list-capture-devices 2>$null)

  $hasCallAssist = ($playbackOut | Select-String -Pattern 'CallAssist' -Quiet) -and ($captureOut | Select-String -Pattern 'CallAssist' -Quiet)
  $hasVmVaioIn = ($playbackOut | Select-String -Pattern 'Voicemeeter Input|CABLE.*Input|Virtual' -Quiet)
  $hasVmAuxIn = ($playbackOut | Select-String -Pattern 'Voicemeeter AUX Input|Hi-Fi Cable|CABLE-B' -Quiet)
  $hasVmCapture = ($captureOut | Select-String -Pattern 'Voicemeeter Out|CABLE.*Output|Virtual' -Quiet)

  if ($hasCallAssist) {
    Write-Check 'OK' '虚拟声卡驱动' '已检测到自研 CallAssist 极简无头驱动（零第三方软件）'
  } elseif ($hasVmVaioIn -and $hasVmAuxIn -and $hasVmCapture) {
    Write-Check 'OK' '虚拟声卡驱动' '已检测到双通道虚拟端点（内置 WASAPI AudioEngine 自动托管，无需手工配 VoiceMeeter 界面）'
  } elseif ($hasVmVaioIn -or $hasVmCapture) {
    Write-Check 'WARN' '虚拟声卡驱动' '仅检测到部分虚拟声卡通道，请确认具备两套独立通道（或安装第二层 CallAssist 驱动）'
  } else {
    Write-Check 'WARN' '虚拟声卡驱动' '未检测到双通道虚拟端点（本机模拟来电仍可用，真机电话需虚拟端点）'
  }

  Write-Host "  播放设备 (WASAPI 完整名):" -ForegroundColor DarkGray
  foreach ($line in $playbackOut) {
    if ($line -match '^\s*\[\d+\]') { Write-Host "    $($line.Trim())" -ForegroundColor Gray }
  }
  Write-Host "  录制设备 (WASAPI 完整名):" -ForegroundColor DarkGray
  foreach ($line in $captureOut) {
    if ($line -match '^\s*\[\d+\]') { Write-Host "    $($line.Trim())" -ForegroundColor Gray }
  }
}

# 4. Greeting & Runtime Privacy Check
Write-Section "4. 开场白录音与仓库隐私边界检查"
if (Test-Path $greetingWav) {
  $sizeKb = [Math]::Round((Get-Item $greetingWav).Length / 1KB, 1)
  $metaSummary = ""
  if (Test-Path $greetingMeta) {
    try {
      $m = Get-Content $greetingMeta -Raw -Encoding UTF8 | ConvertFrom-Json
      $metaSummary = " · 音色=$($m.voicePersona) · 语速=$($m.voiceSpeed)x · 已剪切=$($m.isTrimmed)"
    } catch {}
  }
  Write-Check 'OK' '预录开场白 (greeting.wav)' "${sizeKb} KB$metaSummary"
} else {
  Write-Check 'WARN' '预录开场白 (greeting.wav)' '尚未生成（可启动面板录制或运行 npm run bake:greeting）'
}

$trackedRuntime = (& git -C $repoRoot ls-files runtime config.json .env 2>$null)
if ($trackedRuntime) {
  Write-Check 'FAIL' '隐私脱敏红线' "检测到敏感文件被 Git 追踪: $($trackedRuntime -join ', ')"
} else {
  Write-Check 'OK' '隐私脱敏红线' 'runtime/ 与本地配置未被 Git 追踪'
}

Write-Host ""
Write-Host "下一步提示：" -ForegroundColor Cyan
Write-Host "  1. 启动本机控制台：npm start  -> 打开 http://127.0.0.1:4321"
Write-Host "  2. 抓取 Phone Link 来电 UIA 控件树：npm run inspect:phonelink"
Write-Host ""
