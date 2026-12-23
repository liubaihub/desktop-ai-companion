# -*- coding: utf-8 -*-
"""端到端验收:走真实后端的 WebSocket,模拟前端让助手"说一句话",把音频存下来。

这是验收标准("悬浮球回复即御姐音")的直接验证 —— 覆盖 server_v2 -> mouth -> RVC 全链路。
运行(后端需已在 8797 监听):
  backend\\.venv\\Scripts\\python.exe scripts/dev/e2e_tts_test.py
"""
import asyncio
import base64
import json
import os
import time
import wave

import websockets

URL = "ws://127.0.0.1:8797"
TEXT = "你好，我是你的桌面AI助手，很高兴认识你。"
root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(root, "backend", "models", "rvc", "test_e2e.wav")


async def main():
    frames, sr, t0 = [], 16000, None
    async with websockets.connect(URL, max_size=8 * 1024 * 1024) as ws:
        await ws.send(json.dumps({"type": "start"}))
        # 等引擎就绪
        while True:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=300))
            if msg.get("type") == "ready" and (msg.get("engines") or {}).get("ready"):
                print("READY", json.dumps(msg["engines"], ensure_ascii=False))
                break
        t0 = time.time()
        await ws.send(json.dumps({"type": "tts.say", "id": 1, "text": TEXT}))
        while True:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=300))
            t = msg.get("type")
            if t == "tts.begin":
                sr = int(msg.get("sr") or sr)
                print(f"tts.begin sr={sr}")
            elif t == "tts.audio":
                frames.append(base64.b64decode(msg.get("b64") or ""))
            elif t == "tts.end":
                print(f"tts.end seq={msg.get('seq')} ms={msg.get('ms')} cancelled={msg.get('cancelled')}")
                break
            elif t == "error":
                print("ERROR", msg.get("data"))
                return
    pcm = b"".join(frames)
    dur = len(pcm) / 2 / sr
    with wave.open(OUT, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)
    print(f"WROTE {OUT} frames={len(frames)} dur={dur:.2f}s sr={sr} "
          f"wall={time.time()-t0:.2f}s")


if __name__ == "__main__":
    asyncio.run(main())