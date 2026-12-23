import concurrent.futures
import json
import os
import time
import urllib.request
import zipfile

UA = {"User-Agent": "Mozilla/5.0"}
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WHEELS = os.path.join(root, "backend", ".rvc-wheels")
os.makedirs(WHEELS, exist_ok=True)


def get(url, timeout=60):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout)


def fetch(url, dst):
    if os.path.exists(dst) and os.path.getsize(dst) > 1024 * 1024:
        print("SKIP", os.path.basename(dst), os.path.getsize(dst))
        return
    t0 = time.time()
    r = get(url, 300)
    got = 0
    with open(dst, "wb") as f:
        while True:
            c = r.read(1 << 20)
            if not c:
                break
            f.write(c)
            got += len(c)
            if got % (30 << 20) < (1 << 20):
                print(f"  {os.path.basename(dst)} {got/1048576:.0f}MB {got/(time.time()-t0)/1048576:.0f}MB/s")
    print(f"DONE {os.path.basename(dst)} {os.path.getsize(dst)} bytes {time.time()-t0:.0f}s")


def pypi_cp311_win(pkg, ver=None):
    url = f"https://pypi.org/pypi/{pkg}/{ver}/json" if ver else f"https://pypi.org/pypi/{pkg}/json"
    j = json.loads(get(url).read())
    for u in (j["urls"] if ver else j["urls"]):
        fn = u["filename"]
        if fn.endswith("win_amd64.whl") and "cp311" in fn:
            return u["url"], fn, u["size"]
    return None, None, None


def pypi_win_wheels(pkgs):
    for pkg, ver in pkgs:
        url, fn, size = pypi_cp311_win(pkg, ver)
        if not url:
            print("MISS", pkg, ver)
            continue
        print(f"{pkg}=={ver}: {fn} {round(size/1048576)}MB")
        fetch(url, os.path.join(WHEELS, fn))


def _range(url, start, end, path):
    req = urllib.request.Request(url, headers={**UA, "Range": f"bytes={start}-{end}"})
    r = urllib.request.urlopen(req, timeout=180)
    with open(path, "r+b") as f:
        f.seek(start)
        remain = end - start + 1
        while remain > 0:
            c = r.read(min(1 << 20, remain))
            if not c:
                break
            f.write(c)
            remain -= len(c)
    r.close()


def fetch_slow(url, dst, workers=10):
    if os.path.exists(dst) and os.path.getsize(dst) > 1024 * 1024:
        print("SKIP", os.path.basename(dst), os.path.getsize(dst))
        return
    req = urllib.request.Request(url, headers={**UA, "Range": "bytes=0-0"})
    r = urllib.request.urlopen(req, timeout=60)
    cr = r.headers.get("Content-Range", "")
    r.close()
    total = int(cr.split("/")[-1]) if "/" in cr else None
    if not total:
        fetch(url, dst)
        return
    with open(dst, "wb") as f:
        f.truncate(total)
    n = workers
    chunk = (total + n - 1) // n
    ranges = [(i * chunk, min(total - 1, (i + 1) * chunk - 1)) for i in range(n)]
    ranges = [x for x in ranges if x[0] <= x[1]]
    print(f"SLOW-DL {os.path.basename(dst)} {total/1048576:.0f}MB x{len(ranges)}")
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        list(ex.map(lambda x: _range(url, x[0], x[1], dst), ranges))
    print(f"DONE {os.path.basename(dst)} {os.path.getsize(dst)}/{total}")


def fetch_rvc_src():
    zip_path = os.path.join(root, "backend", ".rvc-src.zip")
    if os.path.exists(zip_path) and os.path.getsize(zip_path) > 10000:
        print("SKIP rvc source (exists)")
        return
    urls = [
        "https://codeload.github.com/JarodMica/rvc-python/zip/refs/heads/main",
        "https://github.com/JarodMica/rvc-python/archive/refs/heads/main.zip",
        "https://gh-proxy.com/https://github.com/JarodMica/rvc-python/archive/refs/heads/main.zip",
        "https://ghproxy.net/https://github.com/JarodMica/rvc-python/archive/refs/heads/main.zip",
    ]
    for u in urls:
        try:
            print("try", u)
            t0 = time.time()
            r = get(u, 90)
            data = r.read()
            with open(zip_path, "wb") as f:
                f.write(data)
            print(f"OK rvc source {len(data)} bytes {time.time()-t0:.0f}s")
            return
        except Exception as e:  # noqa: BLE001
            print("  fail", type(e).__name__, str(e)[:80])


if __name__ == "__main__":
    print("== pypi wheels ==")
    pypi_win_wheels([
        ("numpy", "1.26.4"),
        ("faiss-cpu", None),
        ("av", None),
        ("scipy", "1.13.1"),
        ("pyworld", "0.3.4"),
        ("praat-parselmouth", None),
    ])
    print("== fairseq (hf-mirror, slow source) ==")
    fetch_slow("https://hf-mirror.com/Jmica/rvc/resolve/main/fairseq-0.12.4-cp311-cp311-win_amd64.whl",
               os.path.join(WHEELS, "fairseq-0.12.4-cp311-cp311-win_amd64.whl"))
    print("== rvc-python source ==")
    fetch_rvc_src()
    # extract source
    zip_path = os.path.join(root, "backend", ".rvc-src.zip")
    src_dir = os.path.join(root, "backend", ".rvc-src")
    if os.path.exists(zip_path):
        if os.path.isdir(src_dir):
            import shutil
            shutil.rmtree(src_dir)
        with zipfile.ZipFile(zip_path) as z:
            z.extractall(src_dir)
        subs = [d for d in os.listdir(src_dir) if os.path.isdir(os.path.join(src_dir, d))]
        print("EXTRACTED", subs)
    print("ALL_WHEELS_READY", WHEELS)