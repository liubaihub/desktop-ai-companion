# Backend local-voice env rebuild (py3.10 + ASR/TTS models). ASCII-only.
#
# Why fetch wheels with urllib instead of pip: pip stalls on tiny packages in this
# env, urllib saturates the link. Install is fully offline (--no-index --no-deps).
param()
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

$venv = "backend\.venv"
$py = Join-Path $root "$venv\Scripts\python.exe"

function Step($m) { Write-Output ("`n===== " + $m + " =====") }

Step "1/3 venv (Python 3.10)"
if (-not (Test-Path $py)) {
  py -3.10 -m venv $venv
  if (-not (Test-Path $py)) { Write-Output "venv FAIL"; exit 1 }
}
& $py --version

Step "2/3 fetch wheels (numpy / sherpa-onnx / websockets) via urllib"
& py -3.10 -u scripts\dev\fetch_backend.py 2>&1 | Select-Object -Last 8

$wheels = Get-ChildItem "backend\.wheels" -Filter *.whl | ForEach-Object { $_.FullName }
if (-not $wheels) { Write-Output "NO WHEELS DOWNLOADED"; exit 1 }

Step "3/3 offline install + ASR/TTS models"
& $py -m pip install --no-index --no-deps $wheels 2>&1 | Select-Object -Last 5
Write-Output ("pip exit=" + $LASTEXITCODE)
Push-Location backend
& $py setup_models.py --tts 2>&1 | Select-Object -Last 25
$mexit = $LASTEXITCODE
Pop-Location
Write-Output ("models exit=" + $mexit)
Write-Output "BACKEND_SETUP_DONE"