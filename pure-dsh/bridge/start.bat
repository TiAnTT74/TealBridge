@echo off
chcp 65001 >nul
cd /d "%~dp0"
:loop
if exist "state\.watchdog-off" (
    echo [%date% %time%] hold marker state\.watchdog-off present. Watchdog stopping cleanly.
    exit /b 0
)
if exist "..\data\state\.watchdog-off" (
    echo [%date% %time%] hold marker ..\data\state\.watchdog-off present. Watchdog stopping cleanly.
    exit /b 0
)
if defined TEALBRIDGE_DATA_DIR if exist "%TEALBRIDGE_DATA_DIR%\state\.watchdog-off" (
    echo [%date% %time%] hold marker %TEALBRIDGE_DATA_DIR%\state\.watchdog-off present. Watchdog stopping cleanly.
    exit /b 0
)
node src/bridge.js
set code=%errorlevel%
if exist "state\.watchdog-off" (
    echo [%date% %time%] hold marker state\.watchdog-off detected after exit. Watchdog stopping cleanly.
    exit /b 0
)
if exist "..\data\state\.watchdog-off" (
    echo [%date% %time%] hold marker ..\data\state\.watchdog-off detected after exit. Watchdog stopping cleanly.
    exit /b 0
)
if defined TEALBRIDGE_DATA_DIR if exist "%TEALBRIDGE_DATA_DIR%\state\.watchdog-off" (
    echo [%date% %time%] hold marker %TEALBRIDGE_DATA_DIR%\state\.watchdog-off detected after exit. Watchdog stopping cleanly.
    exit /b 0
)
if "%code%"=="2" (
    echo [%date% %time%] bridge already running or held in another window. Exiting.
    exit /b 2
)
echo [%date% %time%] bridge exited (code %code%), restarting in 5 seconds...
ping -n 6 127.0.0.1 >nul
goto loop
