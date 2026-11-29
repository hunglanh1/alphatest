@echo off
chcp 65001 >nul
title LUCKYVN MANAGER - Local PC Server (Port 3456)
cd /d "%~dp0"

echo ====================================================
echo   LUCKYVN MANAGER - CHAY BOT BANG MAY CHU LOCAL PC
echo   - Luu du lieu vinh vien trong thu muc data\
echo   - Ping thap mang Viet Nam, chay muot 20-40+ acc
echo ====================================================
echo.

where node >nul 2>&1
if errorlevel 1 goto :NO_NODE

if exist "node_modules\express\package.json" goto :RUN_SERVER
echo [1/2] Lan dau chay: dang cai dat thu vien (npm install)...
call npm install --omit=dev
if errorlevel 1 goto :NPM_FAIL

:RUN_SERVER
echo [2/2] Dang tat tien trinh cu (neu co) va khoi dong may chu Local tai http://localhost:3456 ...
node "%~dp0scripts\autostart-manager.js" --stop >nul 2>&1
echo       Mo trinh duyet vao: http://localhost:3456
echo       (Hoac tren web chon: May chu Local PC -> http://localhost:3456)
echo.
set PORT=3456
set HOST=0.0.0.0
node server.js
echo.
echo [INFO] May chu da dung. Nhan phim bat ky de dong cua so...
pause >nul
exit /b 0

:NO_NODE
echo [LOI] Chua cai Node.js! Hay tai Node.js LTS tai https://nodejs.org roi chay lai file nay.
pause
exit /b 1

:NPM_FAIL
echo [LOI] Khong cai duoc thu vien npm. Hay kiem tra ket noi mang roi chay lai!
pause
exit /b 1
