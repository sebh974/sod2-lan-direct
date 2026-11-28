@echo off
rem Construit SOD2-LAN.exe. Python 3.10 + frida 17.8.2 + PyInstaller 6.19.
rem La construction se fait dans %TEMP% : un dossier de sortie sur un partage reseau se verrouille.
set B=%TEMP%\sod2lan_build
if not exist "%B%\src" mkdir "%B%\src"
copy /y "%~dp0src\sod2_lan.py" "%B%\src\" >nul
copy /y "%~dp0src\host_listen.js" "%B%\src\" >nul
copy /y "%~dp0src\client_open.js" "%B%\src\" >nul
copy /y "%~dp0src\engine_log.js" "%B%\src\" >nul
copy /y "%~dp0src\block_telemetry.js" "%B%\src\" >nul
cd /d "%B%\src"
python -m PyInstaller --noconfirm --onefile --windowed --name SOD2-LAN --distpath "%B%\dist" --workpath "%B%\work" --specpath "%B%" ^
  --add-data "%B%\src\host_listen.js;." --add-data "%B%\src\client_open.js;." --add-data "%B%\src\engine_log.js;." --add-data "%B%\src\block_telemetry.js;." --collect-all frida sod2_lan.py
echo Exe : %B%\dist\SOD2-LAN.exe
