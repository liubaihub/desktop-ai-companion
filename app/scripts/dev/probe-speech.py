# -*- coding: utf-8 -*-
"""语音探针:
A) 断句代价量化 —— 同一句话「整段一次合成」vs「按逗号切段各合成一次」,对比总时长。
   若切段后总时长明显变长,多出来的就是每段自带的「首静音 + 句末降调 + 尾静音」,
   这正是"逗号听起来像句号"的物理来源。
B) 指令往返实测 —— 本地 VITS 合成 → SenseVoice 回识,看简单指令是否会被听错,
   用来回答「简单指令有没有必要写进热词表」。
"""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np
import sherpa_onnx
from app.config import CONFIG
from app.asr import SenseVoiceASR
from app.tts import SherpaTtsEngine, _find_onnx


def to16k(samples, sr):
    x = np.asarray(samples, dtype=np.float32)
    if sr == 16000 or len(x) == 0:
        return x
    n = int(len(x) * 16000 / sr)
    return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)


def synth(tts, text):
    r = tts.tts.generate(text, tts.sid, 1.0)
    return np.asarray(r.samples, dtype=np.float32), int(r.sample_rate)


def main():
    print("[probe] 加载 TTS ...", flush=True)
    tts = SherpaTtsEngine()
    print("[probe] 加载 ASR ...", flush=True)
    asr = SenseVoiceASR()

    # ---------------- A) 断句代价 ----------------
    print("\n===== A) 断句代价量化 =====", flush=True)
    full = '好的，我马上帮你把系统音量调大一些，现在大概是百分之六十左右。'
    parts = ['好的，我马上帮你把系统音量调大一些，', '现在大概是百分之六十左右。']
    s_full, sr = synth(tts, full)
    d_full = len(s_full) / sr
    d_parts, d_sum = 0.0, 0.0
    for p in parts:
        s_p, s_p_sr = synth(tts, p)
        d_sum += len(s_p) / s_p_sr
    print(f"整段一次合成      : {full}")
    print(f"  -> 时长 {d_full:.3f}s")
    for p in parts:
        print(f"切段合成          : {p}")
    print(f"  -> 各段时长之和 {d_sum:.3f}s")
    print(f"  => 差 {d_sum - d_full:+.3f}s ({(d_sum - d_full) / d_full * 100:+.1f}%)")
    print("     这个差值就是被切碎后多出来的停顿/尾音 —— 切得越碎,差值越大。")

    # 更碎的切法再测一次(模拟当前 lo=8/hi=20 的真实切分结果)
    fine = ['今天北京天气小雨，', '气温二十四度，体感二十二度，', '出门记得带把伞哦。']
    src = ''.join(fine)
    s_src, sr2 = synth(tts, src)
    d_src = len(s_src) / sr2
    d_fine = 0.0
    for p in fine:
        s_p, r_p = synth(tts, p)
        d_fine += len(s_p) / r_p
    print(f"\n原文(整段)        : {src} -> {d_src:.3f}s")
    print(f"按现有规则切 3 段 : 合计 {d_fine:.3f}s  => 差 {d_fine - d_src:+.3f}s ({(d_fine - d_src) / d_src * 100:+.1f}%)")

    # ---------------- B) 指令往返 ----------------
    print("\n===== B) 简单指令 合成->识别 往返 =====", flush=True)
    cmds = [
        '把音量调大一点', '音量调到百分之五十', '静音', '播放下一首', '暂停播放',
        '关机', '取消关机', '锁定屏幕', '截屏', '调高屏幕亮度',
        '打开微信', '打开浏览器', '搜索一下今天天气', '提醒我十分钟后喝水',
        '现在几点', '小硕', '帮我把音量调到三十',
    ]
    bad = 0
    for c in cmds:
        s, sr3 = synth(tts, c)
        txt, _emo = asr.decode(to16k(s, sr3))
        ok = (txt.strip() == c) or (c in txt)
        if not ok:
            bad += 1
        print(f"  {'OK ' if ok else '错!'} 说[{c}] -> 识[{txt.strip()}]")
    print(f"\n  => {len(cmds) - bad}/{len(cmds)} 完全一致;不同 {bad} 条")


if __name__ == "__main__":
    main()
