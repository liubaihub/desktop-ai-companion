"""从妙音-RVC音色模型工坊(klrvc.com)抓取音色模型的试听/参考音频。

用法:
    python scripts/dev/tts-fetch-voices.py                  # 默认关键词
    python scripts/dev/tts-fetch-voices.py 御姐音 青受音     # 自定义关键词

产物:
    backend/preview/voices/<modelId>/<n>_<label>.<ext>
    backend/preview/voices/sources.json
    backend/preview/voices/index.html
"""
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

SITEMAP = "https://klrvc.com/sitemap.xml"
BASE = "https://klrvc.com"
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, "backend", "preview", "voices")
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
AUDIO_RE = re.compile(r'https://apis\.klrvc\.com/[^"\'<>\s\\]+\.(?:mp3|wav|m4a|ogg)')

KEYWORDS = sys.argv[1:] or ["御姐音", "少御音", "青受音", "青叔音"]


def get(url, timeout=30):
    safe = urllib.parse.quote(url, safe=":/?&=#%")
    return urllib.request.urlopen(urllib.request.Request(safe, headers=UA), timeout=timeout).read().decode("utf-8", "ignore")


def fetch_page(mid):
    url = f"{BASE}/zh/mxgf/{mid}"
    try:
        h = get(url)
    except Exception:  # noqa: BLE001
        return None
    tm = re.search(r"<title>(.*?)</title>", h, re.S)
    title = re.sub(r"\s*-\s*妙音.*$", "", tm.group(1)).strip() if tm else f"model-{mid}"
    # 同一 URL 可能出现在多处（顶部播放器 / 内嵌 JSON / 正文），取信息量最大的标签
    order, labels = [], {}
    for m in re.finditer(AUDIO_RE, h):
        u = m.group(0)
        if u not in order:
            order.append(u)
        back = h[max(0, m.start() - 1500):m.start()]
        tail = back[-80:]
        if "audio_after" in tail:
            lab = "推理后"          # 内嵌 JSON 的 audio_after 就是目标音色
        elif "audio_before" in tail:
            lab = "未推理"
        else:
            heads = re.findall(r"<h[1-6][^>]*>([^<]{1,14})</h[1-6]>", back)
            lab = heads[-1].strip() if heads else "音频"
        if u not in labels or (labels[u] == "音频" and lab != "音频"):
            labels[u] = lab
    audios = [(labels[u], u) for u in order]
    return {"id": mid, "title": title, "url": url, "audios": audios}


def download(url, dst):
    if os.path.exists(dst) and os.path.getsize(dst) > 0:
        return True
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    try:
        # URL 里可能有中文文件名，必须先转义，否则 urllib 报 ascii 编码错
        safe = urllib.parse.quote(url, safe=":/?&=#%")
        data = urllib.request.urlopen(urllib.request.Request(safe, headers=UA), timeout=60).read()
        with open(dst, "wb") as f:
            f.write(data)
        return True
    except Exception as e:  # noqa: BLE001
        print(f"   下载失败 {url.rsplit('/', 1)[-1]}: {repr(e)[:70]}")
        return False


def hint(label):
    if label == "音频":
        return "🎧 试听样本（通常即目标音色）"
    if "推理后" in label or label in ("推理试听", "无伴奏清唱推理", "英文表现"):
        return "✅ " + label + " = 目标音色（推荐做参考音频）"
    if "推理前" in label or "未推理" in label or label in ("原声", "原音"):
        return "⚠️ " + label + " = 原始输入（不是目标音色）"
    if "唱" in label or "歌" in label:
        return "🎵 " + label + "（不适合做 TTS 参考）"
    return label


def build_html(rows):
    p = [
        "<!doctype html><meta charset='utf-8'>",
        "<title>音色参考音频（klrvc.com 妙音工坊）</title>",
        "<style>body{font-family:system-ui,'Microsoft YaHei';max-width:1080px;margin:24px auto;padding:0 16px}",
        ".m{border-top:1px solid #ddd;margin-top:22px;padding-top:12px}",
        ".m h3{margin:0 0 4px;font-size:16px;color:#1a3d6d}",
        ".m a{font-size:12px;color:#888}",
        ".row{display:flex;align-items:center;gap:10px;margin:5px 0}",
        ".lb{width:290px;flex:none;font-size:13px;color:#444}",
        "audio{height:34px}",
        ".tip{background:#fffbe6;border:1px solid #ffe58f;padding:10px 14px;border-radius:6px;font-size:14px}</style>",
        "<h1>音色参考音频</h1>",
        "<div class='tip'><b>怎么用：</b>先听每个模型下 <b>“推理后”</b> 那一条（那才是目标音色）。"
        "选中后，把该文件（5~10 秒即可）作为<b>参考音频</b>喂给 CosyVoice2 / GPT-SoVITS 做零样本克隆，<b>不需要训练</b>。<br>"
        "“未推理”是转换前的原始输入（<b>不是</b>目标音色）；“唱歌表现”是唱歌，不适合当 TTS 参考。</div>",
        f"<p>关键词：{'、'.join(KEYWORDS)}　共 {len(rows)} 个音色模型。"
        "音频来自 klrvc.com（妙音-RVC 音色模型工坊）的官方试听样本，可点标题下的链接去下载对应模型本体。</p>",
    ]
    for r in rows:
        p.append("<div class='m'>")
        p.append(f"<h3>{r['title']}</h3>")
        p.append(f"<a href='{r['url']}' target='_blank'>{r['url']}</a>")
        for label, rel in r["files"]:
            p.append(
                "<div class='row'><span class='lb'>"
                + hint(label)
                + "</span><audio controls preload='none' src='"
                + rel
                + "'></audio></div>"
            )
        p.append("</div>")
    return "\n".join(p)


def main():
    print(f"关键词: {KEYWORDS}")
    os.makedirs(OUT, exist_ok=True)
    cache = os.path.join(OUT, "_crawl.json")
    if os.path.exists(cache):
        with open(cache, encoding="utf-8") as f:
            pages = json.load(f)
        print(f"用爬取缓存: {len(pages)} 个页面（删掉 {cache} 可强制重爬）")
    else:
        sm = get(SITEMAP)
        ids = sorted({int(m) for m in re.findall(r"/zh/mxgf/(\d+)", sm)})
        print(f"sitemap: {len(ids)} 个模型页，开始并发抓取...")
        pages = []
        with ThreadPoolExecutor(max_workers=8) as ex:
            for i, r in enumerate(ex.map(fetch_page, ids)):
                if r:
                    pages.append(r)
                if (i + 1) % 100 == 0:
                    print(f"  已抓 {i + 1}/{len(ids)}")
        with open(cache, "w", encoding="utf-8") as f:
            json.dump(pages, f, ensure_ascii=False)
        print(f"抓到 {len(pages)} 个页面（已缓存）")

    hit = [p for p in pages if any(k in p["title"] for k in KEYWORDS)]
    print(f"命中关键词的模型: {len(hit)}")
    for p in hit:
        print(f"   [{p['id']}] {p['title'][:50]}  ({len(p['audios'])} 音频)")

    os.makedirs(OUT, exist_ok=True)
    rows, total = [], 0
    for p in hit:
        files = []
        for n, (label, u) in enumerate(p["audios"]):
            ext = u.rsplit(".", 1)[-1]
            name = f"{n}_{label}.{ext}"
            rel = f"{p['id']}/{name}"
            if download(u, os.path.join(OUT, str(p["id"]), name)):
                files.append((label, rel))
                total += 1
        if files:
            rows.append({"id": p["id"], "title": p["title"], "url": p["url"], "files": files})

    with open(os.path.join(OUT, "sources.json"), "w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)
    with open(os.path.join(OUT, "index.html"), "w", encoding="utf-8") as f:
        f.write(build_html(rows))
    print(f"[done] 下载 {total} 个音频，{len(rows)} 个模型 -> {OUT}")
    print(f"[done] 试听页: {os.path.join(OUT, 'index.html')}")


if __name__ == "__main__":
    main()