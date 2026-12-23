import json
import os
import time
import urllib.request

UA = {"User-Agent": "Mozilla/5.0"}
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(root, "backend", ".rvc-wheels")
os.makedirs(OUT, exist_ok=True)


def get_cpu_wheel(pkg, ver):
    j = json.loads(urllib.request.urlopen(
        urllib.request.Request(f"https://pypi.org/pypi/{pkg}/{ver}/json", headers=UA), timeout=60).read())
    for u in j["urls"]:
        fn = u["filename"]
        if fn.endswith("win_amd64.whl") and "cp311" in fn and "cu1" not in fn.lower():
            return u["url"], fn, u["size"]
    return None, None, None


def fetch(url, dst):
    if os.path.exists(dst) and os.path.getsize(dst) > 1024 * 1024:
        print("SKIP", os.path.basename(dst), os.path.getsize(dst))
        return
    t0 = time.time()
    req = urllib.request.Request(url, headers=UA)
    r = urllib.request.urlopen(req, timeout=300)
    got = 0
    with open(dst, "wb") as f:
        while True:
            c = r.read(1 << 20)
            if not c:
                break
            f.write(c)
            got += len(c)
            if got % (20 << 20) < (1 << 20):
                dt = time.time() - t0
                print(f"  {os.path.basename(dst)} {got/1048576:.0f}MB  {got/dt/1048576:.2f}MB/s")
    print(f"DONE {os.path.basename(dst)} {os.path.getsize(dst)} bytes in {time.time()-t0:.0f}s")


for pkg, ver in (("torch", "2.3.1"), ("torchaudio", "2.3.1")):
    url, fn, size = get_cpu_wheel(pkg, ver)
    if not url:
        print(pkg, "wheel not found")
        continue
    print(f"{pkg}: {fn}  {round(size/1048576)}MB")
    fetch(url, os.path.join(OUT, fn))
print("TORCH_WHEELS_READY", OUT)