@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo SKY THUNDER: http://localhost:8000/index.html
start "" http://localhost:8000/index.html
python -m http.server 8000
