@echo off
setlocal
cd /d "%~dp0"

REM ============================================================
REM  【纯净同事插件模式】
REM  加载官方主程序 + 同事插件 (Infinite-Canvas-ext)
REM  已禁用 feng 插件组，便于排查与测试同事原版功能
REM  单进程、单端口 (默认 3000)
REM ============================================================

set "DISABLE_FENG_EXT=1"
set "APP_DIR=%~dp0Infinite-Canvas"
set "PYEXE=%APP_DIR%\python\python.exe"
if not exist "%PYEXE%" set "PYEXE=python"
if "%CANVAS_EXT_PORT%"=="" set "CANVAS_EXT_PORT=3000"

start "" "%PYEXE%" -m uvicorn combined_bootstrap:app --host 127.0.0.1 --port %CANVAS_EXT_PORT%
timeout /t 6 /nobreak >nul
start "" "http://127.0.0.1:%CANVAS_EXT_PORT%/"
