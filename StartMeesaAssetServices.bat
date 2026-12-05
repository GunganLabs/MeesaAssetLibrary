@echo off
setlocal EnableExtensions
title Meesa Asset Services

set "REPO=%~dp0"
set "COMFY=D:\ComfyUIPortable"
set "COMFY_LAUNCHER=%COMFY%\run_nvidia_gpu.bat"

echo.
echo Stopping listeners on 8188 (ComfyUI), 4310 (admin console) and 4173 (local site)...
call :killport 8188
call :killport 4310
call :killport 4173
ping -n 2 127.0.0.1 >nul

if not exist "%COMFY_LAUNCHER%" (
  echo ERROR: ComfyUI launcher not found:
  echo   %COMFY_LAUNCHER%
  pause
  exit /b 1
)

if not exist "%REPO%admin\.env.local" (
  echo WARNING: admin\.env.local is missing.
  echo Copy admin\.env.local.example to admin\.env.local and set ADMIN_TOKEN.
  pause
)

echo Starting ComfyUI...
start "ComfyUI" /D "%COMFY%" "%COMFY_LAUNCHER%"

echo Starting Meesa Asset admin console...
rem Do not inherit an old token; the console reads admin\.env.local.
set "ADMIN_TOKEN="
start "Meesa Admin" /D "%REPO%" cmd /k "npm run admin"

echo Starting local static site...
cd /d "%REPO%"
start "Meesa Site" cmd /k "npm run serve"

echo Waiting for ComfyUI on port 8188...
for /l %%I in (1,1,90) do (
  netstat -ano | findstr /R /C:":8188 .*LISTENING" >nul 2>&1 && goto :comfy_ready
  ping -n 2 127.0.0.1 >nul
)
echo WARNING: ComfyUI did not open port 8188 within 90 seconds.
goto :open
:comfy_ready
echo ComfyUI is listening on 8188.

:open
ping -n 3 127.0.0.1 >nul
start "" "http://127.0.0.1:4310/generate"
echo.
echo Done. Enter the ADMIN_TOKEN from admin\.env.local on the page.
echo Local gallery: http://127.0.0.1:4173/gallery/
echo Close the ComfyUI, Meesa Admin and Meesa Site windows to stop the services.
exit /b 0

:killport
set "PORT=%~1"
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%PORT% .*LISTENING"') do (
  echo   Stopping PID %%P on port %PORT%
  taskkill /F /PID %%P >nul 2>&1
)
exit /b 0
