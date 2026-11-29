@echo off
chcp 65001 >nul
title RODIVA
cd /d "%~dp0"
call scripts\ensure-node.bat
if errorlevel 1 (
  pause
  exit /b 1
)
node scripts\launch.mjs
echo.
pause
