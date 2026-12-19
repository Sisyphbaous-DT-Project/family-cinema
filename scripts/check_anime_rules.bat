@echo off
setlocal
cd /d "%~dp0..\media-server" || exit /b 1
go run -mod=readonly ./tools/rulecheck %*
set "result=%errorlevel%"
if "%~1"=="" pause
exit /b %result%
