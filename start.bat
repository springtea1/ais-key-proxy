@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [AIS Key Hub] 正在启动局域网多密钥反代服务...
start "" http://127.0.0.1:8866
node server.mjs
pause
