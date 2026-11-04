@echo off
setlocal
cd /d "%~dp0"

REM ============================================================
REM  【三方全功能增强模式】
REM  加载官方主程序 + 同事插件 + feng 插件组 (Infinite-Canvas-ext.feng)
REM  包含 UI 侧边栏净化、右键结构化分类、专业剪辑器、悬浮下载等 16 项增强
REM  单进程、单端口 (默认 3000)
REM ============================================================

set "DISABLE_FENG_EXT=0"
set "APP_DIR=%~dp0Infinite-Canvas"
set "PYEXE=%APP_DIR%\python\python.exe"
if not exist "%PYEXE%" set "PYEXE=python"
if "%CANVAS_EXT_PORT%"=="" set "CANVAS_EXT_PORT=3000"

start "" "%PYEXE%" -m uvicorn combined_bootstrap:app --host 127.0.0.1 --port %CANVAS_EXT_PORT%
timeout /t 6 /nobreak >nul
start "" "http://127.0.0.1:%CANVAS_EXT_PORT%/"
