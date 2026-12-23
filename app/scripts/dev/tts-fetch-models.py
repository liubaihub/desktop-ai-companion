# -*- coding: utf-8 -*-
"""下载 Kokoro / MatchaTTS 模型到 backend/models（经 GitHub 镜像，自动解压，可续传）。

用法（需 backend/.venv）：
  .venv\\Scripts\\python.exe scripts\\dev\\tts-fetch-models.py kokoro
  .venv\\Scripts\\python.exe scripts\\dev\\tts-fetch-models.py matcha
  .venv\\Scripts\\python.exe scripts\\dev\\tts-fetch-models.py all

下载项：
  kokoro  kokoro-multi-lang-v1_0.tar.bz2（中英 53 说话人，model.onnx 约 310MB）
  matcha  matcha-icefall-zh-baker.tar.bz2 + vocos-22khz-univ.onnx 声码器
"""
import os
import sys
import tarfile
import urllib.request

_PROJECT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MODELS = os.path.join(_PROJECT, "backend", "models")
GH = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
MIRRORS = ["https://gh-proxy.com/{url}", "https://ghproxy.net/{url}", "{url}"]

KOKORO_PKG = "kokoro-multi-lang-v1_0"
MATCHA_PKG = "matcha-icefall-zh-baker"
VOCODER = "vocos-22khz-univ.onnx"


def download(url, dest, label):
    if os.path.exists(dest):
        print(f"[fetch] 已存在 {dest}，跳过")
        return
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    last = None
    for mk in MIRRORS:
        real = mk.format(url=url)
        try:
            print(f"[fetch] 下载 {label} via {real[:70]}...")
            req = urllib.request.Request(real, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=180) as r, open(dest + ".part", "wb") as f:
                total = int(r.headers.get("Content-Length") or 0)
                done = 0
                mark = 0
                while True:
                    c = r.read(1 << 20)
                    if not c:
                        break
                    f.write(c)
                    done += len(c)
                    if total and done - mark >= 20 * (1 << 20):
                        mark = done
                        print(f"[fetch]   {label} {done // 1048576}MB / {total // 1048576}MB", flush=True)
            os.replace(dest + ".part", dest)
            print(f"[fetch] {label} 完成 ({os.path.getsize(dest) // 1048576}MB)")
            return
        except Exception as e:  # noqa: BLE001
            last = e
            print(f"[fetch] 镜像失败: {e}")
    raise SystemExit(f"[fetch] 下载失败({label}): {last}")


def unpack(tb, pkg):
    target = os.path.join(MODELS, pkg)
    print(f"[fetch] 解压 {os.path.basename(tb)} -> {target} ...")
    with tarfile.open(tb, "r:bz2") as t:
        t.extractall(MODELS)
    print(f"[fetch] 解压完成")


def fetch_kokoro():
    tb = os.path.join(MODELS, f"{KOKORO_PKG}.tar.bz2")
    download(f"{GH}/tts-models/{KOKORO_PKG}.tar.bz2", tb, f"{KOKORO_PKG}.tar.bz2")
    if not os.path.isdir(os.path.join(MODELS, KOKORO_PKG)):
        unpack(tb, KOKORO_PKG)


def fetch_matcha():
    tb = os.path.join(MODELS, f"{MATCHA_PKG}.tar.bz2")
    download(f"{GH}/tts-models/{MATCHA_PKG}.tar.bz2", tb, f"{MATCHA_PKG}.tar.bz2")
    if not os.path.isdir(os.path.join(MODELS, MATCHA_PKG)):
        unpack(tb, MATCHA_PKG)
    download(f"{GH}/vocoder-models/{VOCODER}", os.path.join(MODELS, VOCODER), VOCODER)


if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "all"
    if which in ("kokoro", "all"):
        fetch_kokoro()
    if which in ("matcha", "all"):
        fetch_matcha()
    print("[fetch] 全部完成")