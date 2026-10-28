@echo off
chcp 65001 >nul
title Muse Register - Attach AdsPower Window
cd /d "C:\Users\Administrator\.workbuddy\2026-10-21-11-51-51\master"
set GPT_REGISTER_DATA_DIR=C:\Users\Administrator\AppData\Roaming\gpt-register-pro
set NODE=C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2\node.exe
echo ============================================================
echo   Muse Registration - ATTACH mode
echo   Drive the fingerprint browser window you already opened
echo   (CDP via DevToolsActivePort, no vendor API needed)
echo ============================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "& { & '%NODE%' scripts/muse-register.js --mode=full --driver=attach --count=1 2>&1 | Tee-Object -FilePath '_run_attach_log.txt' }"
echo.
echo ==================== DONE - press any key ====================
pause
