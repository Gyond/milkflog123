@echo off
cd /d "%~dp0"
set "PY=C:\Users\17492\AppData\Local\Programs\Python\Python314\python.exe"
set "PYARG="
if exist "%PY%" goto run
set "PY=py"
set "PYARG=-3"
where py >nul 2>nul
if not errorlevel 1 goto run
set "PY=python"
set "PYARG="
where python >nul 2>nul
if not errorlevel 1 goto run
echo Python 3 not found. Install it or edit PY= in this file.
pause
exit /b 1

:run
echo Serving C:\Users\17492\Desktop\rtf\milk-frog-quiz on http://127.0.0.1:8123/
echo Close this window to stop the server.
start "" /min cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:8123/"
"%PY%" %PYARG% -m http.server 8123
