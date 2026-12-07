@echo off
setlocal
set "_bun=%~dp0..\..\node_modules\bun\bin\bun.exe"
set "_dispatch=%~dp0..\ocx-dispatch.ts"
if exist "%_bun%" (
  if exist "%_dispatch%" (
    "%_bun%" "%_dispatch%" %*
    exit /b %errorlevel%
  )
)
node "%APPDATA%\npm\node_modules\@bitkyc08\opencodex\bin\ocx.mjs" %*
exit /b %errorlevel%
