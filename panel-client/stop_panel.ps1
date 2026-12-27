param(
  [int]$LocalPort = 8336,
  [int]$RemotePort = 8336
)

$ErrorActionPreference = 'SilentlyContinue'
$fwdSpec = "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}"

$procs = Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($fwdSpec) -and $_.ProcessId -ne $PID }

if (-not $procs) {
  Write-Host "[OK] No Muse Doorman Panel tunnel running on port $LocalPort."
  exit 0
}

$count = 0
foreach ($p in $procs) {
  try {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
    Write-Host "[OK] Stopped panel tunnel SSH PID $($p.ProcessId)"
    $count++
  } catch {
    Write-Host "[!] Could not stop PID $($p.ProcessId): $_"
  }
}
Write-Host "[OK] Total stopped: $count"
exit 0
