@echo off
rem Double-click to start the scripted test readers for a live demonstration.
rem Settings: edit the numbers below (speed 4 = four times faster than real reading).
cd /d "%~dp0"
".venv\Scripts\python.exe" scripts\demo_readers.py --speed 4 --minutes 30 --stagger 15
echo.
pause
