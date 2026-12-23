"""下载 CUDA(cu121) 版 torch/torchaudio 到 backend/.rvc-wheels。

为什么用 SJTU 镜像实测吞吐:pytorch.org 0.18MB/s、aliyun 0.11MB/s、**SJTU 7.8MB/s**。
Windows 的 torch+cu121 轮子把 CUDA/cuDNN DLL 全打包在里面(2.4GB),不需要 nvidia-* 包。

用法: backend\\.venv\\Scripts\\python.exe scripts/dev/fetch_torch_cuda.py
"""
import os
import sys
import time
import urllib.request

UA = {"User-Agent": "Mozilla/5.0"}
BASE = "https://mirror.sjtu.edu.cn/pytorch-wheels/cu121"
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
W = os.path.join(root, "backend", ".rvc-wheels")
os.makedirs(W, exist_ok=True)

FILES = [
    ("torch-2.3.1%2Bcu121-cp311-cp311-win_amd64.whl",
     "torch-2.3.1+cu121-cp311-cp311-win_amd64.whl"),
    ("torchaudio-2.3.1%2Bcu121-cp311-cp311-win_amd64.whl",
     "torchaudio-2.3.1+cu121-cp311-cp311-win_amd64.whl"),
]


def total_size(url):
    req = urllib.request.Request(url, headers={**UA, "Range": "bytes=0-0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        cr = r.headers.get("Content-Range") or ""
    try:
        return int(cr.split("/")[-1])
    except Exception:  # noqa: BLE001
        return 0


def download(url, dst):
    want = total_size(url)
    for attempt in range(1, 6):
        have = os.path.getsize(dst) if os.path.exists(dst) else 0
        if want and have >= want:
            print(f"DONE {os.path.basename(dst)} {have}/{want}")
            return True
        headers = dict(UA)
        mode = "wb"
        if have:
            headers["Range"] = f"bytes={have}-"
            mode = "ab"
        try:
            t0 = time.time()
            with urllib.request.urlopen(
                urllib.request.Request(url, headers=headers), timeout=60
            ) as r, open(dst, mode) as f:
                last = have
                while True:
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    f.write(chunk)
                    last += len(chunk)
                    if (last - have) // (64 << 20) != (last - len(chunk) - have) // (64 << 20):
                        sp = (last - have) / 1048576 / max(0.1, time.time() - t0)
                        print(f"  {last/1048576:.0f}MB / {want/1048576:.0f}MB  {sp:.1f}MB/s")
            if not want or os.path.getsize(dst) >= want:
                print(f"OK {os.path.basename(dst)} {os.path.getsize(dst)}")
                return True
            print(f"  不完整, 续传 (attempt {attempt})")
        except Exception as e:  # noqa: BLE001
            print(f"  中断({type(e).__name__}: {str(e)[:60]}), 续传 (attempt {attempt})")
            time.sleep(3)
    return False


if __name__ == "__main__":
    ok = True
    for enc, name in FILES:
        dst = os.path.join(W, name)
        print(f"== {name}")
        if not download(f"{BASE}/{enc}", dst):
            ok = False
    print("TORCH_CUDA_READY" if ok else "TORCH_CUDA_FAIL")
    sys.exit(0 if ok else 1)