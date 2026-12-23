@echo off
rem 本地语音管线一键启动(venv + 依赖 + 服务)
cd /d %~dp0
if not exist .venv (
  echo [run] 创建 Python 虚拟环境...
  python -m venv .venv
)
.venv\Scripts\python.exe -m pip install --disable-pip-version-check -q -r requirements.txt
if errorlevel 1 (
  echo [run] 依赖安装失败,可尝试国内镜像:
  echo   .venv\Scripts\python.exe -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple -r requirements.txt
  pause
  exit /b 1
)
echo [run] 启动本地语音管线 v2(耳+嘴) ws://127.0.0.1:8797 ...
.venv\Scripts\python.exe -m app.server_v2
pause
