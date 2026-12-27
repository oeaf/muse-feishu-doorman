param(
  [switch]$NoOpen,
  [string]$SshUser = $(if ($env:MUSE_SSH_USER) { $env:MUSE_SSH_USER } else { 'YOUR_USER' }),
  [string]$SshHost = $(if ($env:MUSE_SSH_HOST) { $env:MUSE_SSH_HOST } else { 'YOUR_HOST' }),
  [string]$KeyFile = $(if ($env:MUSE_SSH_KEY) { $env:MUSE_SSH_KEY } else { 'YOUR_SSH_KEY' }),
  [int]$LocalPort = 8336,
  [int]$RemotePort = 8336
)

$ErrorActionPreference = 'Stop'
$healthUrl = "http://127.0.0.1:$LocalPort/api/health"
$panelUrl = "http://127.0.0.1:$LocalPort/"

function Test-PanelHealth {
  try {
    $r = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 2 -Proxy $null
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

if (Test-PanelHealth) {
  Write-Host "[OK] Panel tunnel is already active at $panelUrl"
  if (-not $NoOpen) { Start-Process $panelUrl }
  exit 0
}

if ($SshUser -eq 'YOUR_USER' -or $SshHost -eq 'YOUR_HOST') {
  Write-Host "[X] Please configure -SshUser / -SshHost (or MUSE_SSH_USER / MUSE_SSH_HOST env vars) first."
  exit 1
}

if ($KeyFile -ne 'YOUR_SSH_KEY' -and -not (Test-Path $KeyFile)) {
  Write-Host "[X] SSH key not found: $KeyFile"
  exit 1
}

# Clean any stale dead tunnel holding the same forwarding spec
$fwdSpec = "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}"
$stale = Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($fwdSpec) }
foreach ($p in $stale) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}

$logDir = Join-Path $PSScriptRoot 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$errLog = Join-Path $logDir 'ssh-tunnel-err.log'

$sshArgs = @(
  '-N', '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=8',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=20',
  '-o', 'ServerAliveCountMax=3'
)
if ($KeyFile -ne 'YOUR_SSH_KEY') {
  $sshArgs += @('-i', $KeyFile)
}
$sshArgs += @('-L', $fwdSpec, "${SshUser}@${SshHost}")

Write-Host "[*] Starting SSH tunnel to ${SshUser}@${SshHost} -> $panelUrl ..."
$proc = Start-Process -FilePath 'ssh.exe' -ArgumentList $sshArgs -WindowStyle Hidden -RedirectStandardError $errLog -PassThru

$ready = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 500
  if ($proc.HasExited) { break }
  if (Test-PanelHealth) {
    $ready = $true
    break
  }
}

if (-not $ready) {
  Write-Host "[X] Failed to connect to remote panel at $healthUrl"
  if (Test-Path $errLog) {
    $errTxt = (Get-Content $errLog -Raw -ErrorAction SilentlyContinue)
    if ($errTxt) { Write-Host $errTxt }
  }
  if (-not $proc.HasExited) {
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
  }
  exit 1
}

Write-Host "[OK] Muse Doorman Panel ready at $panelUrl (SSH PID: $($proc.Id))"
if (-not $NoOpen) { Start-Process $panelUrl }
exit 0
