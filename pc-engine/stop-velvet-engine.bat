@echo off
setlocal
title Velvet temporary shutdown
set "VELVET_STOP_SCRIPT=%~dp0velvet_bridge.py"

echo.
echo  VELVET TEMPORARY SHUTDOWN
echo  ------------------------
echo  This will look only for:
echo    - The Velvet PC bridge running velvet_bridge.py
echo    - ComfyUI Python processes using its main.py / standalone launcher
echo.
echo  Other Python programs will not be targeted.
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'SilentlyContinue';" ^
  "$bridge = [IO.Path]::GetFullPath($env:VELVET_STOP_SCRIPT);" ^
  "$found = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(python|pythonw|py)\.exe$' -and $_.CommandLine -and (($_.CommandLine.IndexOf($bridge, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($_.CommandLine -match '(?i)ComfyUI[\\/]+main\.py|main\.py.*ComfyUI|--windows-standalone-build')) });" ^
  "if ($found.Count -eq 0) { Write-Host 'No matching Velvet or ComfyUI process was found.'; exit 0 }" ^
  "Write-Host 'Detected processes:';" ^
  "$found | ForEach-Object { Write-Host ('PID ' + $_.ProcessId + '  ' + $_.Name + '  ' + $_.CommandLine) };" ^
  "Write-Host '';" ^
  "$answer = Read-Host 'Type STOP to close only these detected processes';" ^
  "if ($answer -cne 'STOP') { Write-Host 'Cancelled. Nothing was stopped.'; exit 0 }" ^
  "foreach ($process in $found) { try { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop; Write-Host ('Stopped PID ' + $process.ProcessId) } catch { Write-Host ('Could not stop PID ' + $process.ProcessId + ': ' + $_.Exception.Message) } }" ^
  "Start-Sleep -Seconds 2;" ^
  "Write-Host 'Shutdown check complete.';

echo.
echo If a matching process could not be stopped, close its own terminal window
echo with Ctrl+C or close ComfyUI normally.
echo.
pause
endlocal
