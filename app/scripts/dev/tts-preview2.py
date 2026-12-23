# -*- coding: utf-8 -*-
"""试听 Kokoro / MatchaTTS 中文音色，并生成网页播放页便于对比（比 VITS 更自然/有感情）。

用法（模型已用 tts-fetch-models.py 下好后）：
  .venv\\Scripts\\python.exe scripts\\dev\\tts-preview2.py kokoro
  .venv\\Scripts\\python.exe scripts\\dev\\tts-preview2.py matcha

Kokoro 中文音色(女): 45小北 46小妮 47小小 48小艺；男: 49云健 50云熙 51云霞 52云阳
Matcha 仅 1 个固定女声(baker)。产物写 backend/preview/<engine>/ 并生成 index.html。
"""
import argparse
import glob
import os
import shutil
import tempfile
import wave

import numpy as np

_PROJECT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MODELS = os.path.join(_PROJECT, "backend", "models")
OUT = os.path.join(_PROJECT, "backend", "preview")

TEXT = "当夜幕降临，星光点点，伴随着微风拂面，我在静谧中感受着时光的流转，思念如涟漪荡漾，梦境如画卷展开。"
TEXT_SHORT = "太棒啦！我们出去走走，看看夕阳吧。"

KOKORO_SIDS = {
    45: "女·小北 xiaobei",
    46: "女·小妮 xiaoni",
    47: "女·小小 xiaoxiao",
    48: "女·小艺 xiaoyi",
    49: "男·云健 yunjian",
    50: "男·云熙 yunxi",
    51: "男·云霞 yunxia",
    52: "男·云阳 yunyang",
}


def _ascii_base():
    """sherpa 捆绑的 espeak-ng / kaldifst 用窄字符 fopen，读不了含中文的路径。
    需把其数据文件暂存到纯 ASCII 目录再引用。"""
    for b in (os.environ.get("LOCALAPPDATA"), os.environ.get("TEMP"), tempfile.gettempdir()):
        if b and b.isascii():
            return os.path.join(b, "ai-desktop-companion", "sherpa-ascii")
    return None


def _stage(src, name):
    """把 src 目录复制到 ASCII 路径并返回新路径（已存在则直接复用）。"""
    base = _ascii_base()
    if not base:
        print("[stage] 找不到 ASCII 目录，直接用原路径（可能失败）")
        return src
    dst = os.path.join(base, name)
    if not os.path.isdir(dst):
        try:
            os.makedirs(base, exist_ok=True)
            shutil.copytree(src, dst)
            print(f"[stage] 已暂存 {name} -> {dst}")
        except Exception as e:  # noqa: BLE001
            dst = os.path.join(tempfile.gettempdir(), name)
            if not os.path.isdir(dst):
                shutil.copytree(src, dst)
            print(f"[stage] LOCALAPPDATA 不可写({e})，改用 {dst}")
    return dst


def _build(sherpa_onnx, engine):
    if engine == "kokoro":
        d = os.path.join(MODELS, "kokoro-multi-lang-v1_0")
        lex = ",".join([os.path.join(d, "lexicon-us-en.txt"), os.path.join(d, "lexicon-zh.txt")])
        model = sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=os.path.join(d, "model.onnx"),
            voices=os.path.join(d, "voices.bin"),
            tokens=os.path.join(d, "tokens.txt"),
            data_dir=_stage(os.path.join(d, "espeak-ng-data"), "espeak-ng-data"),
            lexicon=lex,
        )
    else:  # matcha
        d = os.path.join(MODELS, "matcha-icefall-zh-baker")
        model = sherpa_onnx.OfflineTtsMatchaModelConfig(
            acoustic_model=os.path.join(d, "model-steps-3.onnx"),
            vocoder=os.path.join(MODELS, "vocos-22khz-univ.onnx"),
            lexicon=os.path.join(d, "lexicon.txt"),
            tokens=os.path.join(d, "tokens.txt"),
        )
    # 注意：数字/日期/电话的 rule_fsts 规整依赖 kaldifst 读 .fst 二进制，
    # 而项目路径含中文会使其窄字符 fopen 失败（date.fst 打不开）。
    # 试听文本不含数字，故这里暂不启用 rule_fsts（后续跑应用时再解决路径问题）。
    cfg = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(**{engine: model}),
        rule_fsts="",
        max_num_sentences=0,
    )
    return sherpa_onnx.OfflineTts(cfg)


def _write_wav(path, r):
    samples = np.asarray(r.samples, dtype=np.float32)
    audio = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(r.sample_rate))
        w.writeframes(audio.tobytes())


def write_index(engine, entries):
    import html as _html

    rows = []
    for label, name in entries:
        rows.append(
            f'<div class="item"><span class="sid">{_html.escape(label)}</span>'
            f'<audio controls preload="none" src="{name}"></audio></div>'
        )
    rows_html = "\n".join(rows)
    doc = f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{engine} 音色试听</title>
<style>
 body {{ font-family: system-ui, "Microsoft YaHei", sans-serif; margin: 24px; max-width: 780px; }}
 h1 {{ font-size: 18px; }}
 .hint {{ color:#666; font-size:13px; margin-bottom:18px; line-height:1.7; }}
 .item {{ display:flex; align-items:center; gap:14px; padding:7px 0; border-bottom:1px solid #eee; }}
 .sid {{ min-width:150px; color:#333; }}
 audio {{ height:32px; }}
</style></head><body>
<h1>{engine.upper()} 音色试听</h1>
<p class="hint">试听文本：{_html.escape(TEXT)}<br>共 {len(entries)} 个音色，点 ▶ 逐个对比。</p>
{rows_html}
</body></html>"""
    p = os.path.join(OUT, engine, "index.html")
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        f.write(doc)
    return p


def run(engine):
    import sherpa_onnx

    tts = _build(sherpa_onnx, engine)
    out_dir = os.path.join(OUT, engine)
    os.makedirs(out_dir, exist_ok=True)
    entries = []
    if engine == "kokoro":
        for sid, label in KOKORO_SIDS.items():
            name = f"sid-{sid}.wav"
            r = tts.generate(TEXT, sid=sid, speed=1.0)
            _write_wav(os.path.join(out_dir, name), r)
            print(f"  {label} (sid={sid}) -> {engine}/{name} ({len(np.asarray(r.samples))/int(r.sample_rate):.1f}s)")
            entries.append((f"{label}（sid {sid}）", name))
    else:
        for sid, label in ((0, "中文女声 baker"),):
            name = f"sid-{sid}.wav"
            r = tts.generate(TEXT, sid=sid, speed=1.0)
            _write_wav(os.path.join(out_dir, name), r)
            print(f"  {label} (sid={sid}) -> {engine}/{name} ({len(np.asarray(r.samples))/int(r.sample_rate):.1f}s)")
            entries.append((f"{label}（sid {sid}）", name))
    idx = write_index(engine, entries)
    print(f"[preview] 网页播放页：{os.path.relpath(idx, _PROJECT)}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("engine", choices=["kokoro", "matcha"])
    a = ap.parse_args()
    run(a.engine)