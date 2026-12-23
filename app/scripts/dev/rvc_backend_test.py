# -*- coding: utf-8 -*-
"""后端 RVC 链路端到端测试(跑在 backend/.venv, py3.10)。

启用 RVC -> 自动拉起变声服务 -> 合成一句话 -> 存 wav。
运行: backend\\.venv\\Scripts\\python.exe scripts/dev/rvc_backend_test.py
"""
import os
import sys
import wave

root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(root, "backend"))

from app.config import CONFIG  # noqa: E402

CONFIG.data["tts"]["rvc"]["enabled"] = True
# 默认沿用 config.json 里的 device; 需要临时覆盖就设环境变量 RVC_DEVICE
if os.environ.get("RVC_DEVICE"):
    CONFIG.data["tts"]["rvc"]["device"] = os.environ["RVC_DEVICE"]

from app.tts import create_tts  # noqa: E402

TEXT = "你好，我是你的桌面AI助手，很高兴认识你，今天天气不错。"
OUT = os.path.join(root, "backend", "models", "rvc", "test_backend_rvc.wav")


def main():
    tts = create_tts()
    sr = int(getattr(tts, "out_sample_rate", 0) or getattr(tts, "sample_rate", 16000))
    print(f"ENGINE={tts.name} native_sr={getattr(tts, 'sample_rate', 0)} out_sr={sr}")
    if tts.name != "rvc":
        print("!! 未启用 RVC(降级了), 请检查上面日志")
    import time

    t0 = time.time()
    chunks = [c for c in tts.synth_stream(TEXT) if c]
    pcm = b"".join(chunks)
    synth_ms = int((time.time() - t0) * 1000)
    sr = int(getattr(tts, "out_sample_rate", sr) or sr)
    with wave.open(OUT, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)
    print(f"WROTE {OUT}  chunks={len(chunks)}  dur={len(pcm)/2/sr:.2f}s  sr={sr}  synth={synth_ms}ms")
    tts.close()
    print("DONE")


if __name__ == "__main__":
    main()