@echo off
chcp 65001 >nul
title Muse Full Registration Test
cd /d "C:\Users\Administrator\.workbuddy\2026-10-21-11-51-51\master"
set GPT_REGISTER_DATA_DIR=C:\Users\Administrator\AppData\Roaming\gpt-register-pro
set NODE=C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2\node.exe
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
