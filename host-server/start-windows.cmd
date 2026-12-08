@echo off
cd /d "%~dp0"
echo Avvio BMW Remote Browser Host su Windows (porta 8765)...
node server.js %*

