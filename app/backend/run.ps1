# 本地语音管线启动脚本:venv + 依赖 + 服务
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

if (-not (Test-Path "$root\.venv")) {
  Write-Host '[run] 创建 Python 虚拟环境...'
  python -m venv "$root\.venv"
}

& "$root\.venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q -r "$root\requirements.txt"
if ($LASTEXITCODE -ne 0) { Write-Error '依赖安装失败(检查网络或换 pip 镜像: pip install -i https://pypi.tuna.tsinghua.edu.cn/simple -r requirements.txt)' }

Write-Host '[run] 启动本地语音管线 v2(耳+嘴) ws://127.0.0.1:8797 ...'
& "$root\.venv\Scripts\python.exe" -m app.server_v2
