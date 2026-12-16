@echo off
setlocal
cd /d "%~dp0"
title Velvet PC Engine - private LAN mode
echo.
echo  VELVET PC ENGINE
echo  ----------------
echo.
echo  First, start ComfyUI on this PC and make sure its local API is
echo  available at http://127.0.0.1:8188.
echo.
set "VELVET_COMFYUI_URL=http://127.0.0.1:8188"
set /p "COMFYUI_FOLDER=Enter your ComfyUI folder path (the folder containing main.py): "
if defined COMFYUI_FOLDER (
  if exist "%COMFYUI_FOLDER%\temp" (
    set "VELVET_COMFYUI_TEMP_DIR=%COMFYUI_FOLDER%\temp"
    echo Found ComfyUI temp folder. Velvet will remove preview files after sending them.
  ) else (
    echo WARNING: temp folder was not found at "%COMFYUI_FOLDER%\temp".
    echo Set VELVET_COMFYUI_TEMP_DIR manually if your ComfyUI temp folder is elsewhere.
  )
)
echo.
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 "%~dp0velvet_bridge.py"
) else (
  python "%~dp0velvet_bridge.py"
)
if errorlevel 1 (
  echo.
  echo Velvet could not start. Check that Python 3 is installed and available on PATH.
  pause
)
endlocal
