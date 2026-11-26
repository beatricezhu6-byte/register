@echo off
chcp 65001 >nul
title Muse Full Registration Test
cd /d "%~dp0"
set GPT_REGISTER_DATA_DIR=%APPDATA%\gpt-register-pro
set NODE=node
echo ============================================================
echo   Muse Full Registration Test
echo   Chain: 127.0.0.1:8899  -^>  Clash 7897  -^>  CliProxy US
echo   Driver: local (Chrome opens)    Count: 1
echo   Log also saved to: master\_run_log.txt
echo ============================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "& { & '%NODE%' scripts/muse-register.js --mode=full --driver=local --count=1 2>&1 | Tee-Object -FilePath '_run_log.txt' }"
echo.
echo ==================== DONE - press any key ====================
pause
