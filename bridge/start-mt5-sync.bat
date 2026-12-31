@echo off
setlocal
cd /d "%~dp0"
set "PYCMD="

where py >nul 2>nul
if not errorlevel 1 (
  py -3.13 -c "import MetaTrader5" >nul 2>nul
  if not errorlevel 1 set "PYCMD=py -3.13"
)

if not defined PYCMD (
  where python >nul 2>nul
  if not errorlevel 1 (
    python -c "import MetaTrader5" >nul 2>nul
    if not errorlevel 1 set "PYCMD=python"
  )
)

if not defined PYCMD (
  echo.
  echo Python with the MetaTrader5 package was not found.
  echo Install it first:  python -m pip install -r requirements.txt
  echo.
  pause
  exit /b 1
)

%PYCMD% mt5_sync.py --config "%~dp0config.json"
echo.
echo The bridge has stopped. Press any key to close this window.
pause >nul
