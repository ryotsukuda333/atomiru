@echo off
rem miru-swipe local preview (127.0.0.1:45283). No secrets here: enter the token at http://127.0.0.1:45283/setup
setlocal
set "WORKER=%~dp0..\dist-pc\worker.mjs"
if not exist "%WORKER%" (
  echo dist-pc\worker.mjs not found. Build first: node tools\build-preview.mjs
  exit /b 1
)
node "%WORKER%"
