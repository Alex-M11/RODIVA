@echo off
chcp 65001 >nul
title RODIVA (мережа коледжу)
cd /d "%~dp0"
call scripts\ensure-node.bat
if errorlevel 1 (
  pause
  exit /b 1
)
rem Режим LAN: RODIVA відкривається й з телефонів у тій самій мережі (Wi-Fi коледжу)
node scripts\launch.mjs --lan
echo.
pause
