@echo off
setlocal
cd /d "%~dp0"

REM ============================================================
REM  Single-process entry: official main + colleague plugin group
REM  (Infinite-Canvas-ext) + user's plugin group (Infinite-Canvas-ext.feng).
REM  One service, one port (default 3000).
REM ============================================================

set "APP_DIR=%~dp0Infinite-Canvas"
set "PYEXE=%APP_DIR%\python\python.exe"
if not exist "%PYEXE%" set "PYEXE=python"
if "%CANVAS_EXT_PORT%"=="" set "CANVAS_EXT_PORT=3000"

start "" "%PYEXE%" -m uvicorn combined_bootstrap:app --host 127.0.0.1 --port %CANVAS_EXT_PORT%
timeout /t 6 /nobreak >nul
start "" "http://127.0.0.1:%CANVAS_EXT_PORT%/"
