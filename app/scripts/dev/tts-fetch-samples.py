"""下载 IndexTTS2 官方 demo 页的横向对比样本（同一句话 × 多引擎），生成对比网页。

用法: python scripts/dev/tts-fetch-samples.py
产物: backend/preview/compare/<section>/<engine>/<id>.aac  +  index.html
"""
import os
import shutil
import subprocess
import urllib.request

BASE = "https://index-tts.github.io/index-tts2.github.io/"
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, "backend", "preview", "compare")

LABEL = {
    "gt": "真人参考 (Ground Truth)",
    "prompt": "参考音色 (Prompt)",
    "cosyvoice2": "CosyVoice2",
    "indextts2": "IndexTTS2",
    "indextts": "IndexTTS (一代)",
    "maskgct": "MaskGCT",
    "f5": "F5-TTS",
    "sparktts": "SparkTTS",
}
ORDER = ["gt", "prompt", "cosyvoice2", "indextts2", "maskgct", "f5", "sparktts", "indextts"]

EX3_TEXT = {
    "0296": "家居养娃的李娜又重新出现在媒体大众的面前",
    "0735": "(英文样本)",
    "0829": "胡萝卜凉拌或炒鸡蛋味道都是棒极的，胡萝卜骄傲地说。",
    "1013": "(英文样本)",
    "1358": "那些袖珍衣服挂在架子上，远远看上去就像一幅画，可漂亮了。",
    "1806": "(英文样本)",
}
EX1_TEXT = {
    "600": "你在我们屋子里走路的时候，发现路程遥远，这是不足为怪的。",
    "929": "似乎科琳完成的这身午夜蓝套，裙与旧时代的职业女性并无分别。",
    "881": "但到投票前日，内菲斯竟以黑马之姿冲过席尔瓦，日渐下降的支持率。",
    "635": "过了一会一切都结束了，这座山在月光下显得幽静而静谧。",
    "239": "基本上隔一天，小如便会因为不听话而挨揍。",
    "993": "狗狗阿黄同志，当森林学校的门卫有五年啦，工作尽职尽责。",
    "729": "更傻眼的是过了没多久，银行就开始催款了。",
    "810": "其中一只正又两条前肢，抓住一只有自己身体五倍大的死蜘蛛。",
    "500": "他希望能看到灯笼闪一下光，这虽然让他害怕。",
    "1001": "比如有的业主，贪便宜找马路上的游击队来装修。",
    "527": "攀爬上官场高位后，开始给家里的各种亲戚安排工作。",
    "439": "近日，除了葛洲坝股价下跌外，其余三家均有不同程度的上涨。",
    "361": "共同建设面向未来的交通，和出行服务新生态。",
}


def targets():
    items = []
    for sid, text in EX3_TEXT.items():
        for eng in ["gt", "cosyvoice2", "indextts2", "maskgct", "f5", "sparktts", "indextts"]:
            items.append(("ex3", sid, text, eng, f"ex3/out/{eng}/{sid}.aac"))
        items.append(("ex3", sid, text, "prompt", f"ex3/prompt/{sid}.aac"))
    for sid, text in EX1_TEXT.items():
        for eng in ["cosyvoice2", "indextts2", "maskgct", "f5", "sparktts", "indextts"]:
            items.append(("ex1", sid, text, eng, f"ex1/out/{eng}/{sid}.aac"))
        # ex1 的参考音频按情绪命名(ex1/prompt/08_angry_3.aac)而非 id，故不取
    return items


def download(rel):
    dst = os.path.join(OUT, rel)
    if os.path.exists(dst) and os.path.getsize(dst) > 0:
        return True
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    try:
        req = urllib.request.Request(BASE + rel, headers={"User-Agent": "Mozilla/5.0"})
        data = urllib.request.urlopen(req, timeout=30).read()
        with open(dst, "wb") as f:
            f.write(data)
        return True
    except Exception as e:  # noqa: BLE001
        print(f"   跳过 {rel}: {repr(e)[:80]}")
        return False


FFMPEG = shutil.which("ffmpeg") or r"D:\ffmpeg\bin\ffmpeg.exe"


def to_mp3(aac_path):
    """浏览器对裸 ADTS .aac 支持不一致（很多放不了），统一转 mp3 保证能播。"""
    mp3 = os.path.splitext(aac_path)[0] + ".mp3"
    if os.path.exists(mp3) and os.path.getsize(mp3) > 0:
        return True
    if not os.path.exists(FFMPEG):
        return False
    r = subprocess.run(
        [FFMPEG, "-y", "-loglevel", "error", "-i", aac_path,
         "-c:a", "libmp3lame", "-b:a", "128k", mp3]
    )
    return r.returncode == 0 and os.path.exists(mp3) and os.path.getsize(mp3) > 0


def build_html(rows):
    parts = [
        "<!doctype html><meta charset='utf-8'>",
        "<title>中文 TTS 横向对比 (IndexTTS2 官方 demo 样本)</title>",
        "<style>body{font-family:system-ui,'Microsoft YaHei';max-width:1000px;margin:24px auto;padding:0 16px}",
        "h2{margin-top:32px;border-top:1px solid #ddd;padding-top:16px}",
        ".t{font-size:17px;font-weight:600;margin:18px 0 8px;color:#1a3d6d}",
        ".row{display:flex;align-items:center;gap:10px;margin:5px 0}",
        ".lb{width:190px;flex:none;font-size:14px;color:#333}",
        "audio{height:34px}</style>",
        "<h1>中文 TTS 横向对比</h1>",
        "<p>样本来自 IndexTTS2 官方 demo 页，<b>同一句话由不同引擎合成</b>，可直接 A/B。"
        "注意：官方样本用的是各家最佳配置，你本机 6GB 显存跑出来的效果可能略有差异。</p>",
    ]
    for section, title in [("ex3", "第一组：通用句子"), ("ex1", "第二组：更多中文句子")]:
        parts.append(f"<h2>{title}</h2>")
        for sid, text, files in rows[section]:
            parts.append(f"<div class='t'>{text}</div>")
            for eng in ORDER:
                rel = files.get(eng)
                if not rel:
                    continue
                parts.append(
                    "<div class='row'><span class='lb'>"
                    + LABEL.get(eng, eng)
                    + "</span><audio controls preload='none' src='"
                    + rel
                    + "'></audio></div>"
                )
    return "\n".join(parts)


def main():
    os.makedirs(OUT, exist_ok=True)
    ok = 0
    rows = {"ex3": {}, "ex1": {}}
    for section, sid, text, eng, rel in targets():
        if download(rel):
            # 播放路径必须由 rel 推导（rel 含 out/ 这一层），
            # 早先手工拼 section/eng/sid 会漏掉 out/ 导致页面引用到不存在的文件
            aac = os.path.join(OUT, rel)
            play = rel
            if to_mp3(aac):
                play = os.path.splitext(rel)[0] + ".mp3"
            rows[section].setdefault(sid, (text, {}))[1][eng] = play
            ok += 1
    ordered = {}
    for section, texts in (("ex3", EX3_TEXT), ("ex1", EX1_TEXT)):
        ordered[section] = [
            (sid, rows[section][sid][0], rows[section][sid][1])
            for sid in texts
            if sid in rows[section]
        ]
    with open(os.path.join(OUT, "index.html"), "w", encoding="utf-8") as f:
        f.write(build_html(ordered))
    print(f"[done] 下载 {ok} 个样本 -> {OUT}")
    print(f"[done] 对比网页: {os.path.join(OUT, 'index.html')}")


if __name__ == "__main__":
    main()