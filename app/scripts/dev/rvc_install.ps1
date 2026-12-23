# Offline install of RVC runtime into backend/.rvc-venv (ASCII only)
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root
$py = Join-Path $root "backend\.rvc-venv\Scripts\python.exe"
$W = Join-Path $root "backend\.rvc-wheels"
$sp = Join-Path $root "backend\.rvc-venv\Lib\site-packages"

function Step($m) { Write-Output ("`n===== " + $m + " =====") }

Step "1/5 install wheels (offline, no-index no-deps)"
# 排除 Python 版本回填 shim(会遮蔽 stdlib 或拒绝在 3.11 安装)
$all = Get-ChildItem $W -Filter *.whl | Where-Object {
  $_.Name -notmatch '^(dataclasses|aiocontextvars|standard_aifc|standard_chunk|standard_sunau)-'
}
# torch: 有 CUDA 版就只装 CUDA 版, 否则同包两版本会互相覆盖
if ($all | Where-Object { $_.Name -like 'torch-*cu121*' }) {
  Write-Output "detected CUDA torch wheels -> skipping CPU ones"
  $all = $all | Where-Object {
    $_.Name -notlike 'torch-2.3.1-cp311*' -and $_.Name -notlike 'torchaudio-2.3.1-cp311*'
  }
}
# 同名多版本收敛(如 fetch_all 与 fetch_pin 各下了不同版 hydra_core),否则 pip 报 ResolutionImpossible
& $py -u (Join-Path $PSScriptRoot "dedup_wheels.py") $W 2>&1 | Select-Object -Last 6
$wheels = Get-ChildItem $W -Filter *.whl | ForEach-Object { $_.FullName }
Write-Output ("wheels: " + $wheels.Count)
& $py -m pip install --no-index --no-deps $wheels 2>&1 | Select-Object -Last 4
Write-Output ("pip exit=" + $LASTEXITCODE)

Step "2/5 antlr4 (sdist -> site-packages)"
$antlr = Join-Path $W "antlr4_src\antlr4-python3-runtime-4.9.3\src\antlr4"
if (Test-Path $antlr) {
  if (Test-Path (Join-Path $sp "antlr4")) { Remove-Item (Join-Path $sp "antlr4") -Recurse -Force }
  Copy-Item $antlr (Join-Path $sp "antlr4") -Recurse -Force
  Write-Output "antlr4 copied"
} else { Write-Output "WARN antlr4 src missing" }

Step "3/5 rvc-python (pure python -> site-packages)"
$src = Get-ChildItem (Join-Path $root "backend\.rvc-src") -Directory | Select-Object -First 1
$pkg = Join-Path $src.FullName "rvc_python"
if (Test-Path (Join-Path $sp "rvc_python")) { Remove-Item (Join-Path $sp "rvc_python") -Recurse -Force }
Copy-Item $pkg (Join-Path $sp "rvc_python") -Recurse -Force
Write-Output "rvc_python copied"

Step "4/5 base models -> rvc_python/base_model"
$bm = Join-Path $sp "rvc_python\base_model"
New-Item -ItemType Directory -Force -Path $bm | Out-Null
Copy-Item (Join-Path $root "backend\models\rvc\base_model\*") $bm -Force
Get-ChildItem $bm | Select-Object Name, @{n='MB';e={[math]::Round($_.Length/1MB,1)}} | Format-Table -AutoSize

Step "5/5 VERIFY"
& $py -c "import torch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())" 2>&1
& $py -c "import numpy, scipy, librosa, faiss, av, pyworld, parselmouth, torchcrepe, soundfile; print('core deps OK')" 2>&1
& $py -c "import fairseq; print('fairseq', fairseq.__version__)" 2>&1
& $py -c "import antlr4; print('antlr4 OK')" 2>&1
& $py -c "from rvc_python.infer import RVCInference; print('RVCInference OK')" 2>&1

Write-Output "`n===== INSTALL DONE ====="