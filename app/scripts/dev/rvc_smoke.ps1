# RVC smoke test: base VITS -> RVC voice conversion -> mp3 previews
# Run after scripts\dev\setup-rvc.ps1 has finished.
# NOTE: ASCII-only.
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root
$d = Join-Path $root "backend\models\rvc"
$ff = "D:\ffmpeg\bin\ffmpeg.exe"
if (-not (Test-Path $ff)) { $ff = "ffmpeg" }

Write-Output "===== 1/3 base VITS -> test_input.wav ====="
& (Join-Path $root "backend\.venv\Scripts\python.exe") -u scripts\dev\rvc_gen_input.py

Write-Output "`n===== 2/3 RVC conversion -> test_output.wav ====="
$rvcArgs = @("-u", "scripts\dev\rvc_convert.py")
if ($args -contains "--cpu") { $rvcArgs += "--cpu" }
& (Join-Path $root "backend\.rvc-venv\Scripts\python.exe") @rvcArgs

Write-Output "`n===== 3/3 mp3 previews ====="
& $ff -y -loglevel error -i (Join-Path $d "test_input.wav") -ar 44100 -b:a 128k (Join-Path $d "preview_base.mp3")
& $ff -y -loglevel error -i (Join-Path $d "test_output.wav") -ar 44100 -b:a 128k (Join-Path $d "preview_rvc.mp3")
Get-ChildItem (Join-Path $d "*.mp3") | Select-Object Name, @{n='KB';e={[math]::Round($_.Length/1KB)}}
Write-Output "`n===== SMOKE DONE ====="