# -*- coding: utf-8 -*-
"""批量试听 VITS 音色：同一句文本按不同 speaker id 合成 wav，并生成网页播放页便于横向比较。

用法（需在已建好的 backend/.venv 下，先跑一次 backend\\run.bat 装好依赖/模型）：

  从项目根目录执行：
    backend\\.venv\\Scripts\\python.exe scripts\\dev\\tts-preview.py --sids 0-20

  一键生成全量（187 个 fanchen-C / 804 个 theresa）并断点续传：
    backend\\.venv\\Scripts\\python.exe scripts\\dev\\tts-preview.py --sids 0-186 --skip-existing

参数：
  --sids  逗号/区间混合，如 "0,1,2" "0-10" "0,5-8,12"（默认 0-10）
  --text  试听文本（默认一句中性中文）
  --model 模型包名（默认读 backend/config.json 的 tts.model，缺省 fanchen-C）
  --out   输出目录（默认 backend/preview）
  --skip-existing  已存在的 sid-N.wav 跳过不重合成（断点续传 / 分批补齐）
  --no-html  不生成 index.html 网页播放页

产物：
  <out>/sid-N.wav   各音色的合成音频
  <out>/index.html  网页播放页：浏览器打开，逐个 ▶ 试听比较（每次运行自动重建，列出目录内全部 wav）
"""
import argparse
import os
import sys
import wave

import numpy as np

_PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_BACKEND_ROOT = os.path.join(_PROJECT_ROOT, "backend")
sys.path.insert(0, os.path.join(_BACKEND_ROOT, "app"))
try:
    from config import CONFIG  # backend/app/config.py 无相对依赖，可单独导入
except Exception:
    CONFIG = None


def _find_onnx(root):
    import glob

    hits = glob.glob(os.path.join(root, "*.onnx"))
    return hits[0] if len(hits) == 1 else None


def parse_sids(s):
    out = []
    for part in str(s).split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return out


def _sid_of(name):
    stem = os.path.splitext(os.path.basename(name))[0]  # "sid-12"
    if not stem.startswith("sid-"):
        return None
    try:
        return int(stem[4:])
    except ValueError:
        return None


def write_index_html(out_dir, pkg, text):
    """扫描 <out>/sid-*.wav，生成含 <audio> 播放器的网页，便于浏览器逐条试听。"""
    import glob
    import html as _html

    wavs = glob.glob(os.path.join(out_dir, "sid-*.wav"))
    items = []
    for w in wavs:
        sid = _sid_of(w)
        if sid is not None:
            items.append((sid, os.path.basename(w)))
    items.sort(key=lambda t: t[0])

    rows = []
    for sid, name in items:
        rows.append(
            f'<div class="item"><span class="sid">sid-{sid}</span>'
            f'<audio controls preload="none" src="{name}"></audio></div>'
        )
    body = "\n".join(rows) if rows else '<p class="empty">（暂无 wav，先运行生成）</p>'
    doc = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VITS 音色试听 · {_html.escape(pkg)}</title>
<style>
  body {{ font-family: system-ui, "Microsoft YaHei", sans-serif; margin: 24px; max-width: 860px; }}
  h1 {{ font-size: 18px; }}
  .hint {{ color: #666; font-size: 13px; margin-bottom: 18px; line-height: 1.7; }}
  .item {{ display: flex; align-items: center; gap: 14px; padding: 7px 0; border-bottom: 1px solid #eee; }}
  .sid {{ min-width: 70px; font-variant-numeric: tabular-nums; color: #333; }}
  audio {{ height: 32px; }}
  .empty {{ color: #999; }}
</style>
</head>
<body>
<h1>VITS 音色试听 — {_html.escape(pkg)}</h1>
<p class="hint">试听文本：{_html.escape(text)}<br>
共 <b>{len(items)}</b> 个音色，点 ▶ 逐个比较；选中的 sid 写进 backend/config.json 的 tts.voice，重启 run.bat 生效。</p>
{body}
</body>
</html>"""
    path = os.path.join(out_dir, "index.html")
    with open(path, "w", encoding="utf-8") as f:
        f.write(doc)
    return path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sids", default="0-10")
    ap.add_argument("--text", default="你好呀，我是你的桌面语音助手，今天心情不错，我们可以随便聊聊。")
    ap.add_argument("--model", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--skip-existing", action="store_true")
    ap.add_argument("--no-html", action="store_true")
    args = ap.parse_args()

    import sherpa_onnx  # noqa: 需在 backend/.venv 下运行

    models_dir = os.path.join(_BACKEND_ROOT, "models")
    pkg = args.model or (CONFIG.get("tts", {}).get("model") if CONFIG else None) or "vits-zh-hf-fanchen-C"
    root = os.path.join(models_dir, pkg)
    model = _find_onnx(root)
    if not model:
        print(f"[preview] 找不到 {root}\\*.onnx，先运行 backend\\run.bat 下载模型：{pkg}")
        sys.exit(1)

    out_dir = args.out or os.path.join(_BACKEND_ROOT, "preview")
    os.makedirs(out_dir, exist_ok=True)

    tokens = os.path.join(root, "tokens.txt")
    lexicon = os.path.join(root, "lexicon.txt")
    dict_dir = os.path.join(root, "dict")
    if not os.path.isdir(dict_dir):
        dict_dir = root if os.path.exists(os.path.join(root, "jieba.dict.utf8")) else None

    vits_kw = dict(model=model, lexicon=lexicon, tokens=tokens)
    if dict_dir:
        vits_kw["dict_dir"] = dict_dir
    tts = sherpa_onnx.OfflineTts(
        sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                vits=sherpa_onnx.OfflineTtsVitsModelConfig(**vits_kw)
            ),
            max_num_sentences=0,
        )
    )

    sids = parse_sids(args.sids)
    print(f"[preview] 模型 {pkg} | 文本：{args.text}")
    done = skipped = 0
    for sid in sids:
        out_wav = os.path.join(out_dir, f"sid-{sid}.wav")
        if args.skip_existing and os.path.exists(out_wav):
            print(f"  sid={sid:>3d} 已存在，跳过")
            skipped += 1
            continue
        r = tts.generate(args.text, sid, 1.0)
        samples = np.asarray(r.samples, dtype=np.float32)
        audio = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
        with wave.open(out_wav, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(int(r.sample_rate))
            w.writeframes(audio.tobytes())
        dur = len(audio) / max(int(r.sample_rate), 1)
        print(f"  sid={sid:>3d} -> {os.path.relpath(out_wav, _BACKEND_ROOT)} ({dur:.1f}s)")
        done += 1

    print(f"[preview] 本次新合成 {done} 个，跳过 {skipped} 个，输出目录 {out_dir}")
    if not args.no_html:
        idx = write_index_html(out_dir, pkg, args.text)
        print(f"[preview] 网页播放页：{os.path.relpath(idx, _PROJECT_ROOT)}（浏览器打开逐个试听）")
    print("[next] 选好 sid 后写进 backend/config.json 的 tts.voice，重启 run.bat。")


if __name__ == "__main__":
    main()