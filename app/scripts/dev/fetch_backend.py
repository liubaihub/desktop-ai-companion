# -*- coding: utf-8 -*-
"""按 包==版本 定向下载后端(py3.10)轮子到 backend/.wheels,优先平台轮子。
用法: backend\\.venv\\Scripts\\python.exe scripts/dev/fetch_backend.py

为什么自己下轮子再离线装: 本环境 pip 下不动(50KB 都超时), urllib 能跑满速。
"""
import json
import os
import urllib.request

UA = {"User-Agent": "Mozilla/5.0"}
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
W = os.path.join(root, "backend", ".wheels")
os.makedirs(W, exist_ok=True)

PYTAG = "cp310"  # backend/.venv = py3.10


def _prerelease(v):
    import re
    return bool(re.search(r"(a\d+|b\d+|rc\d+|dev\d+|post\d+)", v))


def _compatible(fn):
    if fn.endswith("py3-none-any.whl") or fn.endswith("py2.py3-none-any.whl"):
        return True
    if "win_amd64" not in fn:
        return False
    return PYTAG in fn or "abi3" in fn or "py3-none" in fn


def _py_ok(rp):
    if not rp:
        return True
    import re
    m = re.match(r">=\s*(\d+)\.(\d+)", rp)
    if m and (int(m.group(1)), int(m.group(2))) > (3, 10):
        return False
    m = re.match(r"<\s*(\d+)\.(\d+)", rp)
    if m and (int(m.group(1)), int(m.group(2))) <= (3, 10):
        return False
    return True


def fetch(pkg, ver=None):
    try:
        if ver:
            j = json.loads(urllib.request.urlopen(
                urllib.request.Request(f"https://pypi.org/pypi/{pkg}/{ver}/json",
                                       headers=UA), timeout=60).read())
            files = [f for f in j["urls"] if f["filename"].endswith(".whl")
                     and _compatible(f["filename"]) and _py_ok(f.get("requires_python"))]
        else:
            j = json.loads(urllib.request.urlopen(
                urllib.request.Request(f"https://pypi.org/pypi/{pkg}/json", headers=UA),
                timeout=60).read())
            files = []
            imported = False
            import re
            for v in sorted(j.get("releases", {}), key=_vkey, reverse=True):
                if _prerelease(v):
                    continue
                cands = [f for f in j["releases"][v] if f["filename"].endswith(".whl")
                         and _compatible(f["filename"]) and _py_ok(f.get("requires_python"))]
                if cands:
                    files = cands
                    break
    except Exception as e:  # noqa: BLE001
        print(f"MISS {pkg} {ver or ''}: {e}")
        return None
    if not files:
        print(f"MISS {pkg} {ver or ''} (no compatible wheel)")
        return None
    files.sort(key=lambda f: 0 if "win_amd64" in f["filename"] else 1)
    f = files[0]
    dst = os.path.join(W, f["filename"])
    if os.path.exists(dst) and os.path.getsize(dst) == f["size"]:
        print("SKIP", f["filename"])
        return dst
    r = urllib.request.urlopen(urllib.request.Request(f["url"], headers=UA), timeout=600)
    with open(dst, "wb") as fh:
        fh.write(r.read())
    print("OK", f["filename"], os.path.getsize(dst))
    return dst


def _vkey(v):
    import re
    v2 = re.sub(r"(a\d*|b\d*|rc\d*|post\d*|dev\d*).*", "", v)
    out = []
    for p in re.split(r"[.\-]", v2):
        m = re.match(r"(\d+)", p)
        out.append(int(m.group(1)) if m else 0)
    while len(out) < 4:
        out.append(0)
    return tuple(out[:4])


if __name__ == "__main__":
    fetch("numpy", "1.26.4")
    if not fetch("sherpa-onnx", "1.13.7"):
        # 精确版本不存在则退到最新兼容版
        fetch("sherpa-onnx")
    # 关键:sherpa-onnx 是 meta 包,onnxruntime.dll 在 sherpa-onnx-core 里。
    # 缺它时 _sherpa_onnx.pyd 会按 DLL 搜索顺序加载系统旧 onnxruntime.dll(如
    # C:\Windows\System32 的 1.17),报 "API version 27 not available" 而崩溃。
    fetch("sherpa-onnx-core", "1.13.7")
    fetch("websockets", "12.0")
    print("BACKEND_WHEELS_DONE")