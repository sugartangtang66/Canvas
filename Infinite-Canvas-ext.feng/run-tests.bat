@echo off
setlocal
set "FENG_PYTHON=%~dp0..\Infinite-Canvas\python\python.exe"
if not exist "%FENG_PYTHON%" (
  echo Cannot find bundled Python: "%FENG_PYTHON%"
  exit /b 2
)
"%FENG_PYTHON%" -B -X utf8 "%~dp0tests\run_tests.py" %*
exit /b %ERRORLEVEL%
