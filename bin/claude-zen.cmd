@echo off
REM zen-claude for Windows: shim so the command works from cmd and PowerShell.
setlocal
REM Prefer PowerShell 7 when installed. The .ps1 runs on 5.1 too, so this is an
REM upgrade (faster startup, real modules) and not a requirement.
set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0claude-zen.ps1" %*
exit /b %ERRORLEVEL%