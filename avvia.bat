@echo off
rem Avvia ClaudeBot come programma (senza installarlo). Per installarlo: npm run dist, poi apri dist\ClaudeBot-Setup-*.exe
cd /d "%~dp0"
if not exist node_modules (
  echo Installo le dipendenze...
  call npm install
)
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
