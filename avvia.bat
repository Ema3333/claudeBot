@echo off
rem Starts ClaudeBot as a program (without installing it). To install it: npm run dist, then open dist\ClaudeBot-Setup-*.exe
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install
)
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
