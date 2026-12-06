@echo off
rem ---------------------------------------------------------------------------
rem Dafeiyu client -> DSH hub launcher (kept out of server.mjs on purpose).
rem ASCII only: cmd parses .bat/.cmd files in the local code page.
rem ---------------------------------------------------------------------------
set "LAUNCH=%USERPROFILE%\.dsh\dsh-launch.ps1"
if exist "%LAUNCH%" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%LAUNCH%"
    exit /b %errorlevel%
)
where dsh >nul 2>nul
if %errorlevel%==0 (
    start "" cmd /c dsh web --port 3080
    exit /b 0
)
echo [dsh] launcher not found: %LAUNCH%
exit /b 1
