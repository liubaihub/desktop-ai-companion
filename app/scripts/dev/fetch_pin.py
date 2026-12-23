"""按 包==版本 定向下载单个轮子(优先平台轮子)到 backend/.rvc-wheels。
用法: python scripts/dev/fetch_pin.py soundfile==0.14.0 hydra-core==1.3.2
"""
import json
import os
import sys
import urllib.request

UA = {"User-Agent": "Mozilla/5.0"}
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
W = os.path.join(root, "backend", ".rvc-wheels")
os.makedirs(W, exist_ok=True)


def fetch(pkg, ver=None):
    if ver:
        url = f"https://pypi.org/pypi/{pkg}/{ver}/json"
        j = json.loads(urllib.request.urlopen(
            urllib.request.Request(url, headers=UA), timeout=60).read())
        files = [f for f in j["urls"] if f["filename"].endswith(".whl")]
    else:
        j = json.loads(urllib.request.urlopen(
            urllib.request.Request(f"https://pypi.org/pypi/{pkg}/json", headers=UA),
            timeout=60).read())
        rels = j.get("releases", {})
        files = []
        for v in sorted(rels, key=_ver_key, reverse=True):
            if _prerelease(v):
                continue
            cands = [f for f in rels[v]
                     if f["filename"].endswith(".whl") and _compatible(f["filename"])
                     and _py_ok(f.get("requires_python"))]
            if cands:
                files = cands
                break
    if not files:
        print("MISS", pkg, ver or "(latest)", "(no wheel)")
        return None
    files.sort(key=lambda f: 0 if "win_amd64" in f["filename"] else 1)
    f = files[0]
    dst = os.path.join(W, f["filename"])
    if os.path.exists(dst) and os.path.getsize(dst) == f["size"]:
        print("SKIP", f["filename"])
        return dst
    r = urllib.request.urlopen(urllib.request.Request(f["url"], headers=UA), timeout=300)
    with open(dst, "wb") as fh:
        fh.write(r.read())
    print("OK", f["filename"], os.path.getsize(dst))
    return dst


def _ver_key(v):
    import re
    v2 = re.sub(r"(a\d*|b\d*|rc\d*|post\d*|dev\d*).*", "", v)
    out = []
    for p in re.split(r"[.\-]", v2):
        m = re.match(r"(\d+)", p)
        out.append(int(m.group(1)) if m else 0)
    while len(out) < 4:
        out.append(0)
    return tuple(out[:4])


def _prerelease(v):
    import re
    return bool(re.search(r"(a\d+|b\d+|rc\d+|dev\d+|post\d+)", v))


def _compatible(fn):
    if fn.endswith("py3-none-any.whl") or fn.endswith("py2.py3-none-any.whl"):
        return True
    if "win_amd64" not in fn:
        return False
    return "cp311" in fn or "abi3" in fn or "py2.py3-none" in fn or "py3-none" in fn


def _py_ok(rp):
    if not rp:
        return True
    import re
    m = re.match(r">=\s*(\d+)\.(\d+)", rp)
    if m:
        want = (int(m.group(1)), int(m.group(2)))
        if want > (3, 11):
            return False
    m2 = re.match(r"<\s*(\d+)\.(\d+)", rp)
    if m2:
        want = (int(m2.group(1)), int(m2.group(2)))
        if want <= (3, 11):
            return False
    return True


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        if "==" in arg:
            pkg, _, ver = arg.partition("==")
            fetch(pkg, ver)
        else:
            fetch(arg, None)