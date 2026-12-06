@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Meesa Asset Services

rem One launcher for the whole local stack:
rem   ComfyUI (8188) + Ollama (11434) + admin console (4310) + static site (4173)
rem
rem Usage:
rem   StartMeesaAssetServices.bat            start whatever is not already running
rem   StartMeesaAssetServices.bat /restart   stop the four services, then start them
rem
rem Re-running with no arguments is safe: anything already listening is left alone.

set "REPO=%~dp0"
set "COMFY=D:\ComfyUIPortable"
set "COMFY_LAUNCHER=%COMFY%\run_nvidia_gpu.bat"
set "RESTART=0"
if /i "%~1"=="/restart" set "RESTART=1"

echo.
echo Meesa Asset Services
echo   repo : %REPO%
echo   comfy: %COMFY%
echo.

if "%RESTART%"=="1" (
  echo Stopping listeners on 8188 ^(ComfyUI^), 11434 ^(Ollama^), 4310 ^(admin^), 4173 ^(site^)...
  call :killport 8188
  call :killport 11434
  call :killport 4310
  call :killport 4173
  ping -n 3 127.0.0.1 >nul
)

call :ensure_comfy
call :ensure_ollama
call :ensure_admin
call :ensure_site

echo.
echo Waiting for services...
call :waitport 8188 90 "ComfyUI"
call :waitport 11434 60 "Ollama"
call :waitport 4310 60 "admin console"
call :waitport 4173 60 "site"

echo.
echo Service summary:
call :report 8188 "ComfyUI"        http://127.0.0.1:8188/
call :report 11434 "Ollama"        http://127.0.0.1:11434/api/tags
call :report 4310 "admin console"  http://127.0.0.1:4310/generate
call :report 4173 "site"           http://127.0.0.1:4173/gallery/

echo.
ping -n 2 127.0.0.1 >nul
start "" "http://127.0.0.1:4310/generate"
echo Done. Enter the ADMIN_TOKEN from admin\.env.local on the page.
echo Close the ComfyUI, Meesa Admin and Meesa Site windows to stop those services.
echo Ollama keeps running; use "taskkill /IM ollama.exe /F" to stop it.
exit /b 0

rem ---------------------------------------------------------------- services

:ensure_comfy
call :isport 8188
if "%LISTENING%"=="1" (
  echo [skip ] ComfyUI already listening on 8188
  exit /b 0
)
if not exist "%COMFY_LAUNCHER%" (
  echo [ERROR] ComfyUI launcher not found:
  echo         %COMFY_LAUNCHER%
  goto :fail
)
echo [start] ComfyUI
start "ComfyUI" /D "%COMFY%" "%COMFY_LAUNCHER%"
exit /b 0

:ensure_ollama
call :isport 11434
if "%LISTENING%"=="1" (
  echo [skip ] Ollama already listening on 11434
  exit /b 0
)
where ollama >nul 2>&1
if errorlevel 1 (
  echo [WARN ] ollama is not on PATH; skipping. Install from https://ollama.com/download
  exit /b 0
)
echo [start] Ollama
rem Keep it in its own minimised window so the console stays readable.
start "Ollama" /MIN ollama serve
exit /b 0

:ensure_admin
call :isport 4310
if "%LISTENING%"=="1" (
  echo [skip ] admin console already listening on 4310
  exit /b 0
)
if not exist "%REPO%admin\.env.local" (
  echo [WARN ] admin\.env.local is missing.
  echo         Copy admin\.env.local.example to admin\.env.local and set ADMIN_TOKEN.
  pause
)
echo [start] admin console
rem Do not inherit an old token; the console reads admin\.env.local.
set "ADMIN_TOKEN="
start "Meesa Admin" /D "%REPO%" cmd /k "npm run admin"
exit /b 0

:ensure_site
call :isport 4173
if "%LISTENING%"=="1" (
  echo [skip ] site already listening on 4173
  exit /b 0
)
echo [start] site
start "Meesa Site" /D "%REPO%" cmd /k "npm run serve"
exit /b 0

rem ------------------------------------------------------------------ helpers

:waitport
set "WP_PORT=%~1"
set "WP_MAX=%~2"
set "WP_NAME=%~3"
set /a WP_I=0
:waitport_loop
call :isport %WP_PORT%
if "%LISTENING%"=="1" (
  exit /b 0
)
set /a WP_I+=1
if %WP_I% GEQ %WP_MAX% (
  echo [WARN ] %WP_NAME% did not open port %WP_PORT% within %WP_MAX% seconds
  exit /b 1
)
ping -n 2 127.0.0.1 >nul
goto :waitport_loop

:report
set "RP_PORT=%~1"
set "RP_NAME=%~2"
set "RP_URL=%~3"
call :isport %RP_PORT%
if "%LISTENING%"=="1" (
  echo   [up]   %RP_NAME%  %RP_URL%
) else (
  echo   [DOWN] %RP_NAME%  %RP_URL%
)
exit /b 0

:isport
set "LISTENING=0"
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%~1 .*LISTENING"') do set "LISTENING=1"
exit /b 0

:killport
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%~1 .*LISTENING"') do (
  echo   stopping PID %%P on port %~1
  taskkill /F /PID %%P >nul 2>&1
)
exit /b 0

:fail
echo.
echo Startup aborted.
pause
exit /b 1
