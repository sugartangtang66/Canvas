@echo off
setlocal
cd /d "%~dp0"

if exist "%~dp0data\api.env" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~dp0data\api.env") do (
    if not "%%A"=="" set "%%A=%%B"
  )
)

REM Real launcher must override any Dry-run flags inherited from its parent shell.
set "CANVAS_EXT_DRY_RUN_IMAGE_TASKS="
set "CANVAS_EXT_DRY_RUN_VIDEO_TASKS="

set "APP_DIR=%~dp0..\Infinite-Canvas"
set "PYEXE=%APP_DIR%\python\python.exe"
if not exist "%PYEXE%" set "PYEXE=python"
if "%CANVAS_EXT_PORT%"=="" set "CANVAS_EXT_PORT=3000"
set "DEPENDENCY_STATE_DIR=%LOCALAPPDATA%\InfiniteCanvasExt"
if "%LOCALAPPDATA%"=="" set "DEPENDENCY_STATE_DIR=%TEMP%\InfiniteCanvasExt"
if not exist "%DEPENDENCY_STATE_DIR%" mkdir "%DEPENDENCY_STATE_DIR%" >nul 2>&1
set "DEPENDENCY_STAMP=%DEPENDENCY_STATE_DIR%\dependencies-cp310-v3"

REM Always verify the interpreter that will run Uvicorn. A stamp copied from an
REM older extension must never hide a missing Accio direct-bridge dependency.
"%PYEXE%" -c "import cryptography, fastapi, httpx, pydantic, requests, uvicorn; from PIL import Image" >nul 2>&1
if not errorlevel 1 goto :dependencies_ready

echo Installing Python dependencies for Infinite Canvas...
"%PYEXE%" -m pip --version >nul 2>&1
if errorlevel 1 if exist "%APP_DIR%\get-pip.py" "%PYEXE%" "%APP_DIR%\get-pip.py" --quiet

REM Install the direct-bridge subset first. Slim migration packages omit wheels,
REM so use them when present and otherwise install this small subset online.
if exist "%~dp0python-packages-cp310\cryptography-46.0.3-cp38-abi3-win_amd64.whl" goto :install_direct_bridge_offline
"%PYEXE%" -m pip install cryptography==46.0.3 cffi==2.0.0 pycparser==2.22 typing-extensions==4.15.0
goto :verify_direct_bridge

:install_direct_bridge_offline
"%PYEXE%" -m pip install --no-index --find-links="%~dp0python-packages-cp310" cryptography==46.0.3 cffi==2.0.0 pycparser==2.22 typing-extensions==4.15.0

:verify_direct_bridge
"%PYEXE%" -c "import cryptography, fastapi, httpx, pydantic, requests, uvicorn; from PIL import Image" >nul 2>&1
if not errorlevel 1 goto :dependencies_ready

REM Repair any other missing packages, preferring local wheels before network.
"%PYEXE%" -m pip install --no-index --find-links="%~dp0python-packages-cp310" --find-links="%APP_DIR%\packages" -r "%~dp0python-requirements-cp310.txt"
if errorlevel 1 "%PYEXE%" -m pip install -r "%~dp0python-requirements-cp310.txt"
if errorlevel 1 goto :dependency_failed
"%PYEXE%" -c "import cryptography, fastapi, httpx, pydantic, requests, uvicorn; from PIL import Image" >nul 2>&1
if errorlevel 1 goto :dependency_failed

:dependencies_ready
> "%DEPENDENCY_STAMP%" echo ready
goto :dependencies_done

:dependency_failed
echo Failed to install Infinite Canvas Python dependencies.
echo Keep the bundled dependency wheels in "python-packages-cp310" or check network access.
exit /b 1

:dependencies_done

echo Starting Infinite Canvas with custom extensions...
echo Visit: http://127.0.0.1:%CANVAS_EXT_PORT%/
echo Press Ctrl+C to stop.
echo.

if defined CANVAS_EXT_BROWSER_URL if defined CANVAS_EXT_SECURE_ORIGIN goto :open_secure_edge
if /i "%CANVAS_EXT_NO_BROWSER%"=="1" goto :start_server
start /b cmd /c "timeout /t 3 /nobreak >nul && start http://127.0.0.1:%CANVAS_EXT_PORT%/"
goto :start_server

:open_secure_edge
set "EDGE_EXE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE_EXE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE_EXE if exist "%LocalAppData%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%LocalAppData%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE_EXE goto :start_server
if not defined CANVAS_EXT_EDGE_PROFILE set "CANVAS_EXT_EDGE_PROFILE=%LocalAppData%\CanvasEdgeSecureProfile"
start /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 3; Start-Process -FilePath '%EDGE_EXE%' -ArgumentList @('--user-data-dir=%CANVAS_EXT_EDGE_PROFILE%', '--unsafely-treat-insecure-origin-as-secure=%CANVAS_EXT_SECURE_ORIGIN%', '--new-window', '%CANVAS_EXT_BROWSER_URL%')"

:start_server
"%PYEXE%" -m uvicorn services.tk.tk_bootstrap:app --host 0.0.0.0 --port %CANVAS_EXT_PORT% --ws-ping-interval 20

echo.
echo Server stopped.
pause
