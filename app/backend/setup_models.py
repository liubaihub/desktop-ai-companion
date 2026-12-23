# -*- coding: utf-8 -*-
"""模型预下载(可选):首次 server start 也会自动下载,本脚本用于提前拉取。

用法:python setup_models.py [--tts]
"""
import sys

sys.path.insert(0, ".")

from app.asr import ensure_models  # noqa: E402


def main():
    print("== 检查/下载 ASR 模型 ==")
    paths = ensure_models()
    for k, v in paths.items():
        print(f"  {k}: {v}")
    if "--tts" in sys.argv:
        print("== 检查/下载 TTS 模型(sherpa vits 兜底引擎) ==")
        from app.tts import SherpaTtsEngine
        SherpaTtsEngine()
        print("  vits-zh 就绪")
    print("完成。")


if __name__ == "__main__":
    main()
