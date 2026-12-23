# -*- coding: utf-8 -*-
"""用 sherpa-onnx VITS 生成一段测试语音, 作为 RVC 变声的输入。
运行: backend\\.venv\\Scripts\\python.exe scripts/dev/rvc_gen_input.py
产物: backend/models/rvc/test_input.wav
"""
import glob
import os
import sys
import wave

root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(root, "backend"))

import numpy as np  # noqa: E402
import sherpa_onnx  # noqa: E402

MODEL_DIR = os.path.join(root, "backend", "models", "vits-zh-hf-fanchen-C")
OUT = os.path.join(root, "backend", "models", "rvc", "test_input.wav")
TEXT = "你好，我是你的桌面AI助手，很高兴认识你，今天天气不错，我们出去走走吧。"


def main():
    onnx = glob.glob(os.path.join(MODEL_DIR, "*.onnx"))
    assert len(onnx) == 1, f"onnx 数量异常: {onnx}"
    dict_dir = os.path.join(MODEL_DIR, "dict")
    if not os.path.isdir(dict_dir):
        dict_dir = None
    kw = dict(
        model=onnx[0],
        lexicon=os.path.join(MODEL_DIR, "lexicon.txt"),
        tokens=os.path.join(MODEL_DIR, "tokens.txt"),
    )
    if dict_dir:
        kw["dict_dir"] = dict_dir
    vits = sherpa_onnx.OfflineTtsVitsModelConfig(**kw)
    tts = sherpa_onnx.OfflineTts(
        sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(vits=vits),
            max_num_sentences=0,
        )
    )
    audio = tts.generate(TEXT, 0, 1.0)
    wav = np.asarray(audio.samples, dtype=np.float32)
    sr = int(audio.sample_rate)
    data = (np.clip(wav, -1, 1) * 32767).astype(np.int16).tobytes()
    with wave.open(OUT, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(data)
    print(f"WROTE {OUT}  dur={round(len(wav) / sr, 2)}s  sr={sr}")


if __name__ == "__main__":
    main()