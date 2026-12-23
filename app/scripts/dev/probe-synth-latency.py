# -*- coding: utf-8 -*-
"""合成耗时探针:不同长度文本的 VITS 合成耗时,用来决定"首段切多长"的取舍。

结论用途:sentence-chunker 的首段门槛(求快) vs 后续门槛(求自然)该怎么定 ——
如果 30 字的合成耗时只比 10 字多一点点,就不该为了让首声快而把句子切碎。
"""
import sys, os, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'backend'))

import numpy as np
from app.tts import SherpaTtsEngine


def main():
    t = SherpaTtsEngine()
    base = '好的，我马上帮你把系统音量调大一些，现在大概是百分之六十左右，需要我再详细说明一下吗。'
    print(f"[probe] 全文 {len(base)} 字")
    for n in (8, 14, 20, 26, 31, 40):
        text = base[:n]
        # 预热一次,避免首调开销污染
        t.tts.generate('好', t.sid, 1.0)
        t0 = time.perf_counter()
        r = t.tts.generate(text, t.sid, 1.0)
        dt = time.perf_counter() - t0
        audio = len(np.asarray(r.samples)) / int(r.sample_rate)
        print(f"  {n:>2} 字 [{text}]")
        print(f"      合成 {dt*1000:7.0f} ms | 音频 {audio:5.2f}s | 实时率 {audio/max(dt,1e-6):4.1f}x")
    print("\n判读:若 20~31 字的合成耗时只比 8~14 字多一点点(<0.3s),")
    print("      就说明'为了首声快而把句子切碎'并不划算 —— 应当把段切长以换取自然断句。")


if __name__ == '__main__':
    main()
