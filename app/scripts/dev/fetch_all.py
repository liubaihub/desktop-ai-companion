import glob
import json
import os
import re
import urllib.request

UA = {"User-Agent": "Mozilla/5.0"}
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WHEELS = os.path.join(root, "backend", ".rvc-wheels")
os.makedirs(WHEELS, exist_ok=True)

# 老/新 Python 的回填 shim: 要么遮蔽 stdlib(dataclasses), 要么在 3.11 上装不了
# (requires-python 排除 3.11)。依赖表里的 python_version 标记我们不解析, 直接黑名单。
BACKPORTS = {
    "dataclasses", "aiocontextvars", "contextvars", "immutables",
    "standard-aifc", "standard-chunk", "standard-sunau", "audioop-lts",
}

# name -> specifier (None = latest)
TOP = {
    "torch": "==2.3.1", "torchaudio": "==2.3.1",
    "numpy": "==1.26.4", "scipy": "==1.13.1", "faiss-cpu": None, "av": None,
    "pyworld": "==0.3.4", "praat-parselmouth": None,
    "librosa": None, "soundfile": "==0.14.0", "ffmpeg-python": None,
    "requests": None, "tqdm": None, "loguru": None, "uvicorn": None,
    "fastapi": None, "pydantic": None, "python-multipart": None,
    "omegaconf": "==2.3.0", "torchcrepe": None,
    # fairseq 0.12.4 deps (fairseq wheel already fetched from hf-mirror)
    # hydra 1.3.x 与 omegaconf 2.3.0 配套; fairseq 的 wheel 元数据也要求 >=1.3.2
    "hydra-core": ">=1.3,<1.4", "sacrebleu": None, "regex": None,
    "cffi": None, "cython": None,
    # fairseq 声明了却没进依赖表的(源码直接 import), 缺一个就 import fairseq 失败
    "bitarray": None, "rotary-embedding-torch": None,
    "einops": None, "sacremoses": None, "sentencepiece": None,
    # omegaconf's runtime (4.9.*) ; hydra wants 4.8 but 4.9.x is backward-compatible
    "antlr4-python3-runtime": ">=4.9,<4.10",
}


def get(url, timeout=60):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60)


def parse_ver(v):
    v = re.sub(r"(a\d*|b\d*|rc\d*|post\d*|dev\d*).*", "", v)
    parts = re.split(r"[.\-]", v)
    out = []
    for p in parts:
        m = re.match(r"(\d+)", p)
        out.append(int(m.group(1)) if m else 0)
    while len(out) < 4:
        out.append(0)
    return tuple(out[:4])


def is_prerelease(v):
    return bool(re.search(r"(a\d+|b\d+|rc\d+|dev\d+|post\d+)", v))


def expand_spec(spec):
    if not spec:
        return None
    parts = []
    for s in [x.strip() for x in spec.split(",") if x.strip()]:
        m = re.match(r"(==|>=|<=|!=|>|<|~=)\s*([\w.*\-+]+)", s)
        if not m:
            return None
        op, t = m.group(1), m.group(2)
        if t.endswith(".*"):
            base = t[:-2]
            nums = [int(x) for x in re.findall(r"\d+", base)]
            bump = list(nums)
            bump[-1] += 1
            parts.append((">=", base))
            parts.append(("<", ".".join(str(x) for x in bump)))
        else:
            parts.append((op, t))
    return parts


def spec_ok(ver, spec):
    ex = expand_spec(spec)
    if ex is None and spec:
        return False
    if not ex:
        return True
    v = parse_ver(ver)
    for op, t in ex:
        tv = parse_ver(t)
        ok = {"==": v == tv, ">=": v >= tv, "<=": v <= tv, ">": v > tv,
              "<": v < tv, "!=": v != tv, "~=": (v >= tv and v <= (tuple(list(tv[:3]) + [tv[3] + 1])))}[op]
        if not ok:
            return False
    return True


def is_compatible(fn):
    if not fn.endswith(".whl"):
        return False
    if fn.endswith("py3-none-any.whl") or fn.endswith("py2.py3-none-any.whl"):
        return True
    if "win_amd64" not in fn:
        return False
    return "cp311" in fn or "abi3" in fn or "py2.py3-none" in fn or "py3-none" in fn


def py_ok(rp):
    """Requires-Python 是否允许 3.11"""
    if not rp:
        return True
    return spec_ok("3.11", rp)


def parse_req(rd):
    if ";" in rd:
        left, marker = rd.split(";", 1)
        if "extra" in marker:
            return None
    else:
        left = rd
    left = left.strip()
    m = re.match(r"([A-Za-z0-9_.\-]+)\s*(.*)", left)
    if not m:
        return None
    name, rest = m.group(1), m.group(2).strip()
    nm = name.lower().replace("_", "-")
    if nm.startswith("nvidia-") or nm in ("triton",) or nm in BACKPORTS:
        return None
    spec = None
    rm = re.match(r"\(?((?:==|>=|<=|!=|>|<|~=)[^()]*)\)?", rest)
    if rm:
        spec = rm.group(1).strip()
    return (name.lower().replace("_", "-"), spec or None)


def best_wheel(pkg, spec):
    try:
        j = json.loads(get(f"https://pypi.org/pypi/{pkg}/json").read())
    except Exception as e:  # noqa: BLE001
        return None, None, None, f"JSONFAIL {e}"
    rels = j.get("releases", {})
    vers = [v for v in rels if not is_prerelease(v) and spec_ok(v, spec)]
    vers.sort(key=parse_ver)
    for v in reversed(vers):
        cands = [f for f in rels[v]
                 if is_compatible(f["filename"]) and py_ok(f.get("requires_python"))]
        if cands:
            # 优先平台专用轮子(自带二进制) 再退到 -any
            cands.sort(key=lambda f: 0 if "win_amd64" in f["filename"] else 1)
            f = cands[0]
            return v, f["url"], f["filename"], ""
    return None, None, None, f"NOWERL spec={spec}"


def deps_of(pkg, ver):
    try:
        vj = json.loads(get(f"https://pypi.org/pypi/{pkg}/{ver}/json").read())
        rd = vj.get("info", {}).get("requires_dist") or []
    except Exception:  # noqa: BLE001
        rd = []
    out = []
    for d in rd:
        r = parse_req(d)
        if r:
            out.append(r)
    return out


def fetch(url, dst):
    if os.path.exists(dst) and os.path.getsize(dst) > 1024:
        return "SKIP"
    r = get(url, 300)
    with open(dst, "wb") as f:
        while True:
            c = r.read(1 << 20)
            if not c:
                break
            f.write(c)
    return f"OK {os.path.getsize(dst)}"


# cleanup pre-release wheels from a previous run
for w in glob.glob(os.path.join(WHEELS, "*.whl")):
    fn = os.path.basename(w)
    if is_prerelease(fn):
        os.remove(w)
        print("rm prerelease", fn)

chosen = {}
queue = [(n, s) for n, s in TOP.items()]
for n, s in queue:
    v, url, fn, err = best_wheel(n, s)
    if not fn:
        print(f"MISS {n} {s}: {err}")
    else:
        chosen[n] = (v, url, fn)
        print(f"TOP {n} {s} -> {v}")

processed = set()
while True:
    new = []
    for n in list(chosen):
        if n in processed:
            continue
        processed.add(n)
        for dn, ds in deps_of(n, chosen[n][0]):
            dn = dn.lower().replace("_", "-")
            if dn in chosen or dn in (x[0] for x in queue) or dn in new or dn == "fairseq":
                continue
            new.append((dn, ds))
    if not new:
        break
    for n, s in new:
        v, url, fn, err = best_wheel(n, s)
        if not fn:
            print(f"MISS {n} {s}: {err}")
        else:
            chosen[n] = (v, url, fn)
            print(f"DEP  {n} {s} -> {v}")

print(f"\n== resolved {len(chosen)} packages, downloading ==")
manifest = []
for n, (v, url, fn) in sorted(chosen.items()):
    status = fetch(url, os.path.join(WHEELS, fn))
    manifest.append((n, v, fn, status))
    if status != "SKIP":
        print(f"  {status} {fn}")

with open(os.path.join(WHEELS, "manifest.txt"), "w", encoding="utf-8") as f:
    for n, v, fn, st in sorted(manifest):
        f.write(f"{n}\t{v}\t{fn}\t{st}\n")

print(f"\nTOTAL {len(chosen)} wheels in {WHEELS}")
print("MANIFEST", os.path.join(WHEELS, "manifest.txt"))