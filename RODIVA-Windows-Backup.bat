@echo off
chcp 65001 >nul
title RODIVA — резервна копія
cd /d "%~dp0"
call scripts\ensure-node.bat
if errorlevel 1 (
  pause
  exit /b 1
)
echo.
echo   Зашифрована резервна копія RODIVA (база, фото, налаштування).
echo   Спершу закрийте вікно RODIVA, якщо воно відкрите.
echo.
node scripts\backup.mjs create
echo.
pause
