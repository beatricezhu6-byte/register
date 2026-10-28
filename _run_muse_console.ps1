$ErrorActionPreference = 'Continue'
Set-Location 'C:\Users\Administrator\.workbuddy\2026-10-21-11-51-51\master'
$env:GPT_REGISTER_DATA_DIR = 'C:\Users\Administrator\AppData\Roaming\gpt-register-pro'
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  Muse Full Registration Test' -ForegroundColor Cyan
Write-Host '  Chain: 127.0.0.1:8899 -> Clash(7897) -> CliProxy' -ForegroundColor Cyan
Write-Host '  Driver: local (Chrome opens)   Count: 1' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
node scripts/muse-register.js --mode=full --driver=local --count=1
Write-Host ''
Write-Host '==================== DONE ====================' -ForegroundColor Green
