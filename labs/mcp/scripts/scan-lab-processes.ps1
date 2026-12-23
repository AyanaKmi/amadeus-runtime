param(
  [Parameter(Mandatory = $true)][string]$LabRoot
)
$ErrorActionPreference = 'Stop'
$serverMarker = Join-Path $LabRoot 'server'
$venvMarker = Join-Path $LabRoot '.venv\Scripts'
$rows = @(Get-CimInstance Win32_Process | Where-Object {
  $_.ProcessId -ne $PID -and $_.CommandLine -and (
    $_.CommandLine -like "*$serverMarker*" -or
    $_.CommandLine -like "*$venvMarker*"
  )
} | Select-Object ProcessId, Name, CommandLine)
@($rows) | ConvertTo-Json -Compress -Depth 3
