@echo off
REM Build the Windows installer (works even though the folder path has spaces)
cd /d "%~dp0"
node "%~dp0node_modules\electron-builder\out\cli\cli.js" --win --x64
echo.
echo Done. Installer is in the "dist" folder.
pause
