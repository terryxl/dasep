@echo off
setlocal
set SD=%SystemRoot%\System32\shutdown.exe
if not exist "%SD%" set SD=shutdown.exe
echo Scheduling shutdown in 120 seconds. Cancel with: shutdown /a
"%SD%" /s /t 120 /c "dasep: auto shutdown in 2 minutes"
if errorlevel 1 echo [FAIL] shutdown request rejected (admin rights may be required).
endlocal
