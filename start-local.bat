@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starte lokalen Test-Server fuer The Mind Net (v0.3.0)...
start "" "http://127.0.0.1:8000/"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 dev-server.py 8000
) else (
  python dev-server.py 8000
)
pause
