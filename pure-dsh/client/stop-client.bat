@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\packages\core\client\client.ps1" -Stop -ClientDir "%~dp0."
timeout /t 2 >nul
