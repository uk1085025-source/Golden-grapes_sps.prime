@echo off
title GRAPES SPS 144H — Wi-Fi Server
echo ============================================================
echo   GRAPES SPS 144H — Pure Wi-Fi Telemetry Server
echo   No USB cable needed! Make sure PC and ESP32 are on "Night"
echo ============================================================
python -c "import flask" 2>NUL
if errorlevel 1 (
  echo Installing Flask...
  pip install -r requirements.txt
)
start "" "http://127.0.0.1:5000"
python server.py
pause
