@echo off
chcp 65001 >nul
title Accio Work 外部 API 中转桥接服务 (监听 8000 端口)
echo ======================================================================
echo    Accio Work 外部通用 API 中转桥接服务
echo    功能：将 Accio Work 本地网关封装为通用 HTTP 接口，外部软件免 Key 调用生图与扩图
echo    计费：自动消耗本机 Accio Work 账号积分
echo ======================================================================
echo.

cd /d "%~dp0"
"%~dp0Infinite-Canvas\python\python.exe" "%~dp0Infinite-Canvas-ext.feng\scripts\start_accio_bridge.py"

if errorlevel 1 (
    echo.
    echo [错误] 桥接服务异常退出，请检查 Python 环境及 Accio Work 桌面端是否启动！
    pause
)
