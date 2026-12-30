@echo off
setlocal DisableDelayedExpansion
if not defined REVIEW_PYTHONW if exist "%~dp0.venv\Scripts\pythonw.exe" set "REVIEW_PYTHONW=%~dp0.venv\Scripts\pythonw.exe"
if not defined REVIEW_PYTHONW for %%P in (pythonw.exe) do set "REVIEW_PYTHONW=%%~$PATH:P"
if not exist "%~dp0logs" mkdir "%~dp0logs"
if not exist "%~dp0launcher.py" (
  >>"%~dp0logs\launcher.log" echo Missing launcher.py
  exit /b 1
)
if not exist "%REVIEW_PYTHONW%" (
  >>"%~dp0logs\launcher.log" echo %date% %time% Missing pythonw.exe - set REVIEW_PYTHONW
  exit /b 1
)
start "" "%REVIEW_PYTHONW%" -B -X utf8 "%~dp0launcher.py" 2>>"%~dp0logs\bootstrap.log"
