@echo off
rem CosyVoice2 零样本音色克隆 一次性安装脚本
rem 前置：NVIDIA 独显 >=6GB（RTX 4050 6GB 可）；先跑过一次 run.bat 建立 .venv
cd /d %~dp0

if not exist .venv (
  echo [cosy] 未找到 .venv，请先运行 backend\run.bat 一次。
  pause
  exit /b 1
)

echo [cosy] 1/4 安装 GPU 版 PyTorch(cu121)，体积大、耗时较长...
.venv\Scripts\python.exe -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu121
if errorlevel 1 ( echo [cosy] torch 安装失败 & pause & exit /b 1 )

echo [cosy] 2/4 克隆 CosyVoice 仓库(含子模块)...
if not exist cosyvoice git clone --recursive https://github.com/FunAudioLLM/CosyVoice.git cosyvoice
if errorlevel 1 ( echo [cosy] 克隆失败 & pause & exit /b 1 )

echo [cosy] 3/4 安装 CosyVoice 依赖...
.venv\Scripts\python.exe -m pip install -r cosyvoice\requirements.txt

echo [cosy] 4/4 下载 CosyVoice2-0.5B 模型(约 2GB)...
.venv\Scripts\python.exe -m pip install modelscope
if exist .venv\Scripts\modelscope.exe (
  .venv\Scripts\modelscope.exe download --model iic/CosyVoice2-0.5B --local_dir models\CosyVoice2-0.5B
) else (
  .venv\Scripts\python.exe -c "from modelscope import snapshot_download; snapshot_download('iic/CosyVoice2-0.5B', local_dir='models/CosyVoice2-0.5B')"
)

echo.
echo [cosy] 完成。接下来：
echo   1) 复制 config.example.json 为 config.json，设 tts.engine=cosyvoice2 + tts.ref_audio=你的5-10s参考wav（旁放同名 .txt 写参考文字）
echo   2) 重启 backend\run.bat，控制台应打印 [tts] 引擎: cosyvoice2
pause