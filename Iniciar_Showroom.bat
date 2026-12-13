@echo off
chcp 65001 >nul
title Showroom Web Local
cd /d "%~dp0server"

rem Python 3.12 instalado para el usuario; si no existe, el lanzador py o el python del PATH
set "PY="
if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined PY (
  where py >nul 2>nul && set "PY=py"
)
if not defined PY set "PY=python"

"%PY%" -c "import numpy, PIL" >nul 2>nul
if errorlevel 1 (
  echo Faltan componentes de Python. Instalando numpy y Pillow...
  "%PY%" -m pip install --user -r "%~dp0requirements.txt"
)

rem --open abre el navegador cuando el servidor ya escucha
"%PY%" -u app.py --open
echo.
pause
