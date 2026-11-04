@echo off
setlocal
cd /d "%~dp0"

REM ============================================================
REM  Infinite-Canvas-ext.feng - user's own plugin group.
REM  Fully independent from the colleague's Infinite-Canvas-ext:
REM  separate port (3100), separate data dir, separate routers.
REM ============================================================

set "APP_DIR=%~dp0..\Infinite-Canvas"
set "PYEXE=%APP_DIR%\python\python.exe"
if not exist "%PYEXE%" set "PYEXE=python"
if "%CANVAS_EXT_PORT%"=="" set "CANVAS_EXT_PORT=3100"

REM Always verify the interpreter that will run Uvicorn.
"%PYEXE%" -c "import fastapi, httpx, pydantic, requests, uvicorn" >nul 2>&1
if not errorlevel 1 goto :dependencies_ready

echo Installing Python dependencies for Infinite Canvas...
"%PYEXE%" -m pip --version >nul 2>&1
if errorlevel 1 if exist "%APP_DIR%\get-pip.py" "%PYEXE%" "%APP_DIR%\get-pip.py" --quiet
"%PYEXE%" -m pip install -r "%~dp0python-requirements-cp310.txt"
if errorlevel 1 goto :dependency_failed
"%PYEXE%" -c "import fastapi, httpx, pydantic, requests, uvicorn" >nul 2>&1
if errorlevel 1 goto :dependency_failed

:dependencies_ready
goto :dependencies_done

:dependency_failed
echo Failed to install Infinite Canvas Python dependencies.
echo Check network access or the python-requirements-cp310.txt file.
exit /b 1

:dependencies_done

echo Starting Infinite Canvas with feng plugin group (port %CANVAS_EXT_PORT%)...
echo Visit: http://127.0.0.1:%CANVAS_EXT_PORT%/
echo Press Ctrl+C to stop.
echo.

if /i "%CANVAS_EXT_NO_BROWSER%"=="1" goto :start_server
start /b cmd /c "timeout /t 3 /nobreak >nul && start http://127.0.0.1:%CANVAS_EXT_PORT%/"

:start_server
"%PYEXE%" -m uvicorn ext_bootstrap:app --host 0.0.0.0 --port %CANVAS_EXT_PORT% --ws-ping-interval 20

echo.
echo Server stopped.
pause
