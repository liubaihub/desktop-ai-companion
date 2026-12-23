# -*- coding: utf-8 -*-
"""连一次本地语音后端(ws://127.0.0.1:8797),触发引擎懒加载并打印结果。

后端在客户端连上时才初始化耳/嘴引擎,所以"后端起来了"不等于"引擎就绪"。
运行: backend\\.venv\\Scripts\\python.exe scripts/dev/ws_probe.py
"""
import asyncio
import json

import websockets

URL = "ws://127.0.0.1:8797"


async def main():
    async with websockets.connect(URL, max_size=8 * 1024 * 1024) as ws:
        # 后端在收到 start 时才初始化耳/嘴引擎(懒加载)
        await ws.send(json.dumps({"type": "start"}))
        for _ in range(120):
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=300)
            except asyncio.TimeoutError:
                print("TIMEOUT waiting for ready")
                return
            msg = json.loads(raw)
            t = msg.get("type")
            if t == "ready":
                print("READY engines =", json.dumps(msg.get("engines"), ensure_ascii=False))
                return
            print("<<", t, json.dumps({k: v for k, v in msg.items() if k != "b64"},
                                      ensure_ascii=False)[:300])


if __name__ == "__main__":
    asyncio.run(main())