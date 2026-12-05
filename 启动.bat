@echo off
chcp 65001 >nul
title 企业商务线索雷达
cd /d "%~dp0"
echo.
echo   企业商务线索雷达  启动中...
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo   没找到 Node.js，请先到 https://nodejs.org 安装 20 或更新的版本，装好后再双击本文件。
  echo.
  pause
  exit /b 1
)
if not exist node_modules (
  echo   第一次运行，正在安装依赖，大约一两分钟...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo   依赖安装失败，请检查网络后再双击本文件。
    pause
    exit /b 1
  )
)
start "" http://localhost:8787
node server\index.mjs
pause
