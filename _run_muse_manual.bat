@echo off
chcp 65001 >nul
title Muse Register - Manual OTP (your own mailbox)
cd /d "C:\Users\Administrator\.workbuddy\2026-10-21-11-51-51\master"
set GPT_REGISTER_DATA_DIR=C:\Users\Administrator\AppData\Roaming\gpt-register-pro
set NODE=C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2\node.exe

if "%~1"=="" (
  echo.
  echo  用法: _run_muse_manual.bat 你的邮箱@gmail.com
  echo.
  pause
  exit /b 1
)

echo ============================================================
echo   Muse Registration - MANUAL OTP
echo   Mailbox : %~1
echo   Driver  : attach (take over the fingerprint window)
echo.
echo   HOW TO: when the page asks for the 6-digit code,
echo           type it INTO THE BROWSER WINDOW yourself,
echo           then click Continue. Script waits up to 6 min.
echo ============================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "& { & '%NODE%' scripts/muse-register.js --mode=full --driver=attach --count=1 --email='%~1' --otp=manual 2>&1 | Tee-Object -FilePath '_run_manual_log.txt' }"
echo.
echo ==================== DONE - press any key ====================
pause
