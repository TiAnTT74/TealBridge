@echo off
chcp 65001 >nul
set "base=%~dp0..\ollama"
set "PATH=%base%\bin;%base%\bin\lib\ollama;%base%\bin\lib\ollama\cuda_v13;%PATH%"
set "HOME=%base%\home"
set "USERPROFILE=%base%\home"
set "OLLAMA_MODELS=%base%\models"
set "OLLAMA_HOST=127.0.0.1:11434"
"%base%\bin\ollama.exe" serve
