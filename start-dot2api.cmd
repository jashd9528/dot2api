@echo off
setlocal
rem Node CLI detaches the server and opens the management page after readiness.
node "%~dp0scripts\dot2api.mjs" start --open %*
set "dot2apiExitCode=%errorlevel%"
exit /b %dot2apiExitCode%
