@echo off
chcp 65001 >nul
title LUCKYVN MANAGER - Cai dat Chay ngam & Tu dong bat khi mo may
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 goto :NO_NODE

if exist "node_modules\express\package.json" goto :CHECK_CF
echo Dang cai thu vien lan dau (npm install)...
call npm install --omit=dev
if errorlevel 1 goto :NPM_FAIL

:CHECK_CF
where cloudflared >nul 2>&1
if not errorlevel 1 goto :RUN_MGR
if exist "%~dp0cloudflared.exe" goto :RUN_MGR
echo Dang tai cloudflared.exe mien phi...
powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile '%~dp0cloudflared.exe'"

:RUN_MGR
node "%~dp0scripts\autostart-manager.js"
echo.
pause
exit /b 0

:NO_NODE
echo [LOI] Chua cai Node.js! Hay tai tai https://nodejs.org
pause
exit /b 1

:NPM_FAIL
echo [LOI] Khong cai duoc npm install.
pause
exit /b 1
