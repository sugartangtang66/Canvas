@echo off
setlocal
cd /d "%~dp0"

if exist "%~dp0data\api.env" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~dp0data\api.env") do (
    if not "%%A"=="" set "%%A=%%B"
  )
)

REM ============================================================
REM  DRY RUN launcher for the combined Infinite Canvas extension.
REM
REM  Sets CANVAS_EXT_DRY_RUN_IMAGE_TASKS=1 so /api/canvas-image-tasks
REM  and /api/canvas-comfy-tasks return SIMULATED responses --
REM  no real provider requests, no credits consumed. See
REM  services/canvas_task_guard.py::dry_run_enabled + create_dry_run_task.
REM
REM  Use this launcher for reproducing the one-click-run "duplicate
REM  submit" issue safely. Output images are the transparent 1x1 PNG
REM  from canvas_task_guard.dry_run_png_bytes().
REM ============================================================

set "APP_DIR=%~dp0..\Infinite-Canvas"
set "PYEXE=%APP_DIR%\python\python.exe"
if not exist "%PYEXE%" set "PYEXE=python"
if "%CANVAS_EXT_PORT%"=="" set "CANVAS_EXT_PORT=3000"
set "DEPENDENCY_STATE_DIR=%LOCALAPPDATA%\InfiniteCanvasExt"
if "%LOCALAPPDATA%"=="" set "DEPENDENCY_STATE_DIR=%TEMP%\InfiniteCanvasExt"
if not exist "%DEPENDENCY_STATE_DIR%" mkdir "%DEPENDENCY_STATE_DIR%" >nul 2>&1
set "DEPENDENCY_STAMP=%DEPENDENCY_STATE_DIR%\dependencies-cp310-v3"

"%PYEXE%" -c "import cryptography, fastapi, httpx, pydantic, requests, uvicorn; from PIL import Image" >nul 2>&1
if not errorlevel 1 goto :dependencies_ready

echo Installing Python dependencies for Infinite Canvas...
"%PYEXE%" -m pip --version >nul 2>&1
if errorlevel 1 if exist "%APP_DIR%\get-pip.py" "%PYEXE%" "%APP_DIR%\get-pip.py" --quiet
"%PYEXE%" -m pip install --no-index --find-links="%~dp0python-packages-cp310" cryptography==46.0.3 cffi==2.0.0 pycparser==2.22 typing-extensions==4.15.0
"%PYEXE%" -c "import cryptography, fastapi, httpx, pydantic, requests, uvicorn; from PIL import Image" >nul 2>&1
if not errorlevel 1 goto :dependencies_ready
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

REM The dry-run switches. Do NOT remove these lines -- they prevent
REM image, ComfyUI, and video requests from reaching paid providers.
set "CANVAS_EXT_DRY_RUN_IMAGE_TASKS=1"
set "CANVAS_EXT_DRY_RUN_VIDEO_TASKS=1"

echo ============================================================
echo   DRY RUN MODE - no real image, ComfyUI, or video tasks submit
echo   CANVAS_EXT_DRY_RUN_IMAGE_TASKS = %CANVAS_EXT_DRY_RUN_IMAGE_TASKS%
echo   CANVAS_EXT_DRY_RUN_VIDEO_TASKS = %CANVAS_EXT_DRY_RUN_VIDEO_TASKS%
echo   Port                            = %CANVAS_EXT_PORT%
echo   Visit: http://127.0.0.1:%CANVAS_EXT_PORT%/
echo   Press Ctrl+C to stop.
echo ============================================================
echo.

start /b cmd /c "timeout /t 3 /nobreak >nul && start http://127.0.0.1:%CANVAS_EXT_PORT%/"
"%PYEXE%" -m uvicorn services.tk.tk_bootstrap:app --host 0.0.0.0 --port %CANVAS_EXT_PORT% --ws-ping-interval 20

echo.
echo Server stopped.
pause
