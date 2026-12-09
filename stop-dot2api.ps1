#requires -Version 5.1
<#
  Stops only the instance whose runtime.json and /health identities match.
  All ownership checks and graceful shutdown are performed by the Node CLI.
#>
[CmdletBinding()]
param(
  [ValidateRange(1, 600)]
  [int]$WaitSeconds = 15
)

$scriptPath = Join-Path $PSScriptRoot 'scripts\dot2api.mjs'
$exitCode = 1
# Preserve native exit codes even when PowerShell 7 enables native error promotion.
$PSNativeCommandUseErrorActionPreference = $false
try {
  & node $scriptPath stop --wait-seconds $WaitSeconds
  $exitCode = $LASTEXITCODE
} catch {
  Write-Error 'Launching the dot2api CLI failed. Install Node.js >= 22 and put node on PATH.' -ErrorAction Continue
}
exit $exitCode
