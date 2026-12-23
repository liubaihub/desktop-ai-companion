import json
import os
import tarfile
import urllib.request

UA = {"User-Agent": "Mozilla/5.0"}
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(root, "backend", ".rvc-wheels")
STAGE = os.path.join(OUT, "antlr4_src")
os.makedirs(OUT, exist_ok=True)

VER = "4.9.3"
j = json.loads(urllib.request.urlopen(urllib.request.Request(
    f"https://pypi.org/pypi/antlr4-python3-runtime/{VER}/json", headers=UA), timeout=60).read())
url = [f["url"] for f in j["urls"] if f["packagetype"] == "sdist"][0]
dst = os.path.join(OUT, f"antlr4-python3-runtime-{VER}.tar.gz")
print("download", url)
r = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120)
with open(dst, "wb") as f:
    f.write(r.read())
print("saved", dst, os.path.getsize(dst))

if os.path.isdir(STAGE):
    import shutil
    shutil.rmtree(STAGE)
with tarfile.open(dst) as t:
    t.extractall(STAGE)

# 定位 antlr4 包目录
found = None
for dirpath, dirnames, _ in os.walk(STAGE):
    if os.path.basename(dirpath) == "antlr4" and "__init__.py" in os.listdir(dirpath):
        found = dirpath
        break
print("antlr4 package at:", found)
print("ANTLR4_READY", found)