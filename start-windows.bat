@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install Node.js 18.18 or later first.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing GHAROMI store and admin dependencies...
  call npm install
  if errorlevel 1 (
    echo Dependency installation failed.
    pause
    exit /b 1
  )
)
if not exist .env (
  copy .env.example .env
  echo Created .env from .env.example.
  echo Add fresh Razorpay TEST credentials and a private admin password.
  echo Never share or commit .env.
  notepad .env
)
call npm start
pause
