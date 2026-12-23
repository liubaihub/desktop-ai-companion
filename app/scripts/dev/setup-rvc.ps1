# RVC inference env setup (Python 3.11 + torch 2.3.1 + rvc-python)
#
# Why not plain pip: pip's downloader is unusable in this environment (hangs even on
# a 50KB package), while stdlib urllib reaches PyPI at 10-40MB/s. So every wheel is
# fetched with urllib first, then installed fully offline (--no-index --no-deps).
#
# NOTE: keep this file ASCII-only (no Chinese literals) to avoid PS encoding mojibake.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\dev\setup-rvc.ps1          # CPU torch
#   powershell -ExecutionPolicy Bypass -File scripts\dev\setup-rvc.ps1 -Cuda    # CUDA torch (~2.4GB)
param([switch]$Cuda)

$ErrorActionPreference = "Continue"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

$venv = "backend\.rvc-venv"
$py = Join-Path $root "$venv\Scripts\python.exe"

function Step($m) { Write-Output ("`n===== " + $m + " =====") }

Step "root check"
Write-Output ("root = " + $root)

Step "1/7 venv (Python 3.11)"
if (-not (Test-Path $py)) {
  py -3.11 -m venv $venv
  if (-not (Test-Path $py)) { Write-Output "venv FAIL"; exit 1 }
}
& $py --version 2>&1
# deliberately no "pip install --upgrade pip": that step needs the network and stalls.

Step "2/7 base models (hubert_base.pt + rmvpe.pt, size-verified)"
& $py -u scripts\dev\fetch_rvc_base.py 2>&1 | Select-Object -Last 4

Step "3/7 fairseq wheel + rvc-python source"
& $py -u scripts\dev\fetch_wheels.py 2>&1 | Select-Object -Last 4

Step "4/7 resolve + download full dependency tree via urllib"
& $py -u scripts\dev\fetch_all.py 2>&1 | Select-Object -Last 12

if ($Cuda) {
  Step "4b/7 CUDA torch (cu121, ~2.4GB from SJTU mirror)"
  # Windows 的 torch+cu121 轮子自带 CUDA/cuDNN DLL, 不需要 nvidia-* 包。
  # 变声推理从"每句数秒"降到亚秒级, 是实际可用的前提。
  & $py -u scripts\dev\fetch_torch_cuda.py 2>&1 | Select-Object -Last 6
}

Step "5/7 extras pip metadata cannot be trusted for"
#  - soundfile: must be the win_amd64 wheel (bundles libsndfile.dll), not the -any one
#  - hydra-core 1.3.2: fairseq's wheel wants >=1.3.2 (PyPI metadata's <1.1 is stale)
#  - bitarray / rotary-embedding-torch: declared fairseq deps
#  - einops / sacremoses / sentencepiece: imported by fairseq but undeclared
& $py -u scripts\dev\fetch_pin.py soundfile==0.14.0 hydra-core==1.3.2 bitarray rotary-embedding-torch einops sacremoses sentencepiece 2>&1

Step "6/7 antlr4-python3-runtime (sdist only, no wheel on PyPI)"
& $py -u scripts\dev\fetch_antlr.py 2>&1 | Select-Object -Last 3

Step "7/7 offline install into the venv"
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev\rvc_install.ps1

Write-Output "`n===== SETUP DONE ====="
Write-Output "smoke test:"
Write-Output "  backend\.venv\Scripts\python.exe scripts\dev\rvc_gen_input.py"
Write-Output "  backend\.rvc-venv\Scripts\python.exe scripts\dev\rvc_convert.py --cpu"