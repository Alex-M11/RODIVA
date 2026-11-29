@echo off
rem RODIVA: перевіряє Node.js 22.12+; якщо його немає — завантажує портативний у runtime\node (scripts\get-node.ps1).
rem Викликається з RODIVA-Windows*.bat через «call»; змінює PATH поточного вікна. Код повернення 1 — Node.js недоступний.
for %%I in ("%~dp0..") do set "RODIVA_ROOT=%%~fI"
if exist "%RODIVA_ROOT%\runtime\node\node.exe" set "PATH=%RODIVA_ROOT%\runtime\node;%PATH%"
where node >nul 2>nul && node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)" && exit /b 0
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0get-node.ps1"
if errorlevel 1 goto failed
set "PATH=%RODIVA_ROOT%\runtime\node;%PATH%"
node -v >nul 2>nul && exit /b 0
:failed
echo.
echo   Не вдалося підготувати Node.js автоматично ^(потрібен інтернет лише для першого запуску^).
echo   Можна встановити Node.js 22 LTS вручну: зараз відкриється сторінка завантаження,
echo   після встановлення знову двічі клацніть файл RODIVA.
echo.
start "" "https://nodejs.org/uk/download"
exit /b 1
