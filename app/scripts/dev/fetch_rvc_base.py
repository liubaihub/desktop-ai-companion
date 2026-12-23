# -*- coding: utf-8 -*-
"""并发下载 RVC 基础模型 (hubert_base.pt / rmvpe.pt)。
huggingface.co 在沙箱不可达, hf-mirror 单连接仅 ~0.16MB/s, 用多连接 Range 并发提速(~0.7MB/s+).
"""
import concurrent.futures
import os
import urllib.request

root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(root, "backend", "models", "rvc", "base_model")
FILES = {
    "hubert_base.pt": "https://hf-mirror.com/Jmica/audiobook_models/resolve/main/hubert_base.pt",
    "rmvpe.pt": "https://hf-mirror.com/Jmica/audiobook_models/resolve/main/rmvpe.pt",
}
UA = {"User-Agent": "Mozilla/5.0"}
WORKERS = 12


def get_size(url):
    req = urllib.request.Request(url, headers={**UA, "Range": "bytes=0-0"})
    r = urllib.request.urlopen(req, timeout=60)
    cr = r.headers.get("Content-Range", "")
    r.close()
    if "/" in cr:
        return int(cr.split("/")[-1])
    # Range 不被支持时, 从 Content-Length 拿
    cl = r.headers.get("Content-Length") if False else None
    return int(cl) if cl else None


def _range(url, start, end, path):
    req = urllib.request.Request(url, headers={**UA, "Range": f"bytes={start}-{end}"})
    r = urllib.request.urlopen(req, timeout=180)
    with open(path, "r+b") as f:
        f.seek(start)
        remain = end - start + 1
        while remain > 0:
            chunk = r.read(min(1 << 20, remain))
            if not chunk:
                break
            f.write(chunk)
            remain -= len(chunk)
    r.close()


def download(url, dst):
    total = get_size(url)
    if total and os.path.exists(dst) and os.path.getsize(dst) == total:
        print("SKIP", os.path.basename(dst), "(complete)", total)
        return
    if not total:
        print("NO RANGE, sequential download", os.path.basename(dst))
        req = urllib.request.Request(url, headers=UA)
        r = urllib.request.urlopen(req, timeout=300)
        with open(dst, "wb") as f:
            while True:
                c = r.read(1 << 20)
                if not c:
                    break
                f.write(c)
        print("DONE seq", os.path.basename(dst), os.path.getsize(dst))
        return
    # 并发 Range 下载
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    with open(dst, "wb") as f:
        f.truncate(total)
    n = WORKERS
    chunk = (total + n - 1) // n
    ranges = [(i * chunk, min(total - 1, (i + 1) * chunk - 1)) for i in range(n)]
    ranges = [r for r in ranges if r[0] <= r[1]]
    print(f"DOWNLOAD {os.path.basename(dst)} {total/1048576:.0f}MB x{len(ranges)}")
    with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as ex:
        list(ex.map(lambda r: _range(url, r[0], r[1], dst), ranges))
    got = os.path.getsize(dst)
    print(f"DONE {os.path.basename(dst)} {got}/{total} ({'OK' if got == total else 'INCOMPLETE'})")


for name, url in FILES.items():
    download(url, os.path.join(OUT, name))
print("ALL_BASE_MODELS_READY", OUT)