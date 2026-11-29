@echo off
chcp 65001 >nul
title LUCKYVN MANAGER - Khoi dong lai Local Server
cd /d "%~dp0"

echo ============================================================
echo   LUCKYVN MANAGER - KHOI DONG LAI LOCAL SERVER BAN MOI NHAT
echo ============================================================
echo.

echo [1/3] Dang tat sach tien trinh cu (cong 3456 + cloudflared)...
node "%~dp0scripts\autostart-manager.js" --stop >nul 2>&1
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":3456 " ^| findstr "LISTENING"') do (
  taskkill /F /T /PID %%p >nul 2>&1
)
taskkill /F /IM cloudflared.exe >nul 2>&1
timeout /t 2 /nobreak >nul

netstat -ano | findstr ":3456 " | findstr "LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo.
  echo [CANH BAO] Cong 3456 VAN DANG BI TIEN TRINH CU GIU!
  echo Nguyen nhan: tien trinh cu dang chay bang quyen Administrator.
  echo.
  echo ==^> CACH SUA: Bam CHUOT PHAI vao file restart-local.bat nay
  echo     roi chon "Run as administrator" ^(Chay voi quyen quan tri^)!
  echo.
  netstat -ano | findstr ":3456 " | findstr "LISTENING"
  pause
  exit /b 1
)

echo [2/3] Cong 3456 da trong sach! Dang bat ban moi nhat...
node "%~dp0scripts\autostart-manager.js" --restart
timeout /t 4 /nobreak >nul

echo [3/3] Dang kiem tra may chu moi tai http://localhost:3456/api/health ...
powershell -NoProfile -Command "try { $r = Invoke-RestMethod -Uri 'http://localhost:3456/api/health' -TimeoutSec 4; Write-Host ('  OK! Phien ban: ' + $r.version + ' | Uptime: ' + $r.uptimeSec + 's | Tinh nang: ' + ($r.features -join ', ')) -ForegroundColor Green } catch { Write-Host ('  Chua ket noi duoc port 3456: ' + $_.Exception.Message) -ForegroundColor Yellow }"
echo.
echo Hoan tat! Bay gio hay bam F5 tai lai trang web ^(http://localhost:3456^).
pause
exit /b 0
