@echo off
title Anima Forge WebUI
cd /d "%~dp0"
if not exist "plugin-bundle\bin\anima-forge-server.mjs" (
  echo [Anima Forge] Building single-file bundle...
  call npm run build
)
node "plugin-bundle\bin\anima-forge-server.mjs" --webui %*
