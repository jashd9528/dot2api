#requires -Version 5.1
<#
  Starts only this workspace's managed dot2api instance (Node.js >= 22).
  Uses loadConfig defaults unless -Port is explicitly supplied.
  Usage: powershell -ExecutionPolicy Bypass -File .\start-dot2api.ps1 [-Port 14326] [-Open]
#>
[CmdletBinding()]
param(
  [ValidateRange(1, 65535)]
  [int]$Port,
  [ValidateRange(1, 600)]
  [int]$WaitSeconds = 30,
  [switch]$Open
)

$scriptPath = Join-Path $PSScriptRoot 'scripts\dot2api.mjs'
$previousPort = $env:DOT2API_PORT
$exitCode = 1
# Preserve native exit codes even when PowerShell 7 enables native error promotion.
$PSNativeCommandUseErrorActionPreference = $false
try {
  if ($PSBoundParameters.ContainsKey('Port')) { $env:DOT2API_PORT = [string]$Port }
  $cliArgs = @('--wait-seconds', [string]$WaitSeconds)
  if ($Open) { $cliArgs += '--open' }
  & node $scriptPath start @cliArgs
  $exitCode = $LASTEXITCODE
} catch {
  Write-Error 'Launching the dot2api CLI failed. Install Node.js >= 22 and put node on PATH.' -ErrorAction Continue
} finally {
  $env:DOT2API_PORT = $previousPort
}
exit $exitCode
