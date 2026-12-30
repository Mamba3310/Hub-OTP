@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or newer is required. Install it from https://nodejs.org and run START.cmd again.
  pause
  exit /b 1
)
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 22 (
  echo Node.js 22 or newer is required ^(found %NODE_MAJOR%^). Install it from https://nodejs.org and run START.cmd again.
  pause
  exit /b 1
)
node server.mjs
if errorlevel 1 pause
