@echo off
setlocal
rem Runtime identity and token-authenticated shutdown only; no process scans.
node "%~dp0scripts\dot2api.mjs" stop %*
set "dot2apiExitCode=%errorlevel%"
exit /b %dot2apiExitCode%
