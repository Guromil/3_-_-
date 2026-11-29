@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 22.18 or newer, then run start-demo.cmd again.
  pause
  exit /b 1
)
node -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major>22 || major===22 && minor>=18 ? 0 : 1)"
if errorlevel 1 (
  echo Update Node.js to version 22.18 or newer.
  pause
  exit /b 1
)
if not exist "node_modules\tesseract.js\package.json" goto install
if exist "node_modules\nodemailer\package.json" goto launch
:install
  call npm.cmd ci
  if errorlevel 1 (
    echo Dependency installation failed. Check the npm output above.
    pause
    exit /b 1
  )
:launch
node server.mjs --demo --open
if errorlevel 1 pause
