# -*- coding: utf-8 -*-
"""本地语音管线 v2 WebSocket 服务(仅 127.0.0.1)。

定位:Python = **耳 + 嘴**(VAD/ASR/TTS)。大脑(LLM、记忆、意图、唤醒门控)在 Electron。
与 v1(`server.py`)的差别:
· 不再自采麦克风/不自放音频(无 sounddevice),音频走 WS 进出 => 吃到浏览器 AEC;
· 不再调 LLM、不存对话历史、不收提示词与 API Key(无 httpx,无凭据过网);
· 每个连接一份独立下行队列(v1 用全局队列 + 多 sender 争抢,多连接会互吞消息);
· 支持二进制帧直接作为上行音频。

上行(前端 -> 服务端)
  {"type":"start"}                     懒加载模型(可能触发下载),完成回 ready
  {"type":"audio","b64":"..."} | <binary PCM16 16k mono>
  {"type":"playback","playing":true|false}
  {"type":"tts.say","id":3,"text":"..."}
  {"type":"tts.cancel"}
  {"type":"reset_vad"}
  {"type":"config","data":{silence_ms,preroll_ms,partial_ms,bargein_ms,vad_threshold,tts:{engine,speed,voice,ref_audio}}}
  {"type":"status"} / {"type":"ping"}

下行(服务端 -> 前端)
  hello{protocol:2,engines}  ready{engines}  speech{speaking}  bargein
  asr.partial{text}  asr.final{id,text,emotion,ms}
  tts.begin{id,sr,channels}  tts.audio{id,seq,b64}  tts.end{id,seq,ms,cancelled}
  info{data}  progress{pct,desc}  error{data}  pong
"""
import asyncio
import base64
import hmac
import json
import os
from urllib.parse import parse_qs, urlparse

import websockets

from .config import CONFIG
from .ears import Ears
from .mouth import Mouth

PROTOCOL = 2

# 可选鉴权口令:留空 = 不校验(仅监听 127.0.0.1,本机单用户场景足够)。
# 需要时设环境变量 LOCAL_PIPELINE_TOKEN,前端须以 ?token=<值> 连接。
AUTH_TOKEN = os.environ.get("LOCAL_PIPELINE_TOKEN", "").strip()


def _token_ok(ws) -> bool:
    # 兼容 websockets 12.x 与 13.x 的路径位置:
    #   12.x: ws.request 为 None,路径在 ws.path;
    #   13.x: ws.request.path 提供路径。
    # 必须先把 request 取出再 getattr —— 直接 getattr(ws.request, ...) 在 request=None
    # 时得到的是空串,会让 `or` 短路链误判"已有路径"而拿不到 ws.path(历史 bug)。
    try:
        req = getattr(ws, "request", None)
        raw = ""
        if req is not None:
            raw = getattr(req, "path", "") or ""
        if not raw:
            raw = getattr(ws, "path", "") or ""
        got = parse_qs(urlparse(raw).query).get("token", [""])[0]
    except Exception:  # noqa: BLE001
        return False
    # 用 bytes 比较:compare_digest 遇到非 ASCII 的 str 会抛 TypeError
    return hmac.compare_digest(got.encode("utf-8"), AUTH_TOKEN.encode("utf-8"))

_clients: "set[asyncio.Queue]" = set()
_loop = None
_loading = False   # 懒加载中(失败后复位,允许重试)

ears = Ears(lambda obj: emit(obj))
mouth = Mouth(lambda obj: emit(obj))


def emit(obj: dict):
    """线程安全广播(工作线程 -> 事件循环)。"""
    if _loop is None:
        return
    try:
        _loop.call_soon_threadsafe(_fanout, obj)
    except RuntimeError:
        pass  # 事件循环已关闭


def _fanout(obj: dict):
    try:
        raw = json.dumps(obj, ensure_ascii=False)
    except (TypeError, ValueError):
        return
    for q in list(_clients):
        try:
            q.put_nowait(raw)
        except asyncio.QueueFull:
            pass


def _engines() -> dict:
    return {
        "asr": "sensevoice-small-int8" if ears.asr else "pending",
        "tts": mouth.tts.name if mouth.tts else CONFIG.get("tts", {}).get("engine", "auto"),
        "tts_sr": getattr(mouth, "sample_rate", None),
        "ready": bool(ears.ready and mouth.ready),
    }


async def _sender(ws, q: "asyncio.Queue"):
    while True:
        raw = await q.get()
        await ws.send(raw)


async def _do_load():
    """加载模型(可能长时间下载),期间上报 info。"""
    loop = asyncio.get_running_loop()
    emit({"type": "info", "data": "正在加载本地语音模型(首次会自动下载)…"})
    info = {}
    info.update(await loop.run_in_executor(None, ears.load) or {})
    info.update(await loop.run_in_executor(None, mouth.load) or {})
    return info


async def handler(ws):
    # 可选鉴权:默认不启用(仅回环,保持开箱可用)。
    # 多用户/远程桌面的机器上设 LOCAL_PIPELINE_TOKEN 后,必须用 ws://.../?token=<值> 连接。
    if AUTH_TOKEN and not _token_ok(ws):
        print("[server] 拒绝未授权连接(token 不匹配)")
        await ws.close(code=1008, reason="unauthorized")
        return

    global _loading
    q: "asyncio.Queue" = asyncio.Queue(maxsize=512)
    _clients.add(q)
    print(f"[server] 前端接入({len(_clients)} 个连接)")
    sender = asyncio.create_task(_sender(ws, q))
    try:
        await ws.send(json.dumps({
            "type": "hello", "protocol": PROTOCOL,
            "engines": _engines(), "config": {
                "silence_ms": CONFIG.get("silence_ms"),
                "bargein_ms": CONFIG.get("bargein_ms"),
                "sample_rate": 16000,
            },
        }, ensure_ascii=False))

        async for raw in ws:
            # 二进制帧 = 上行音频
            if isinstance(raw, (bytes, bytearray)):
                if len(raw) % 2:
                    await ws.send(json.dumps({"type": "error", "data": "PCM16 帧长度必须为偶数"}, ensure_ascii=False))
                elif ears.ready:
                    ears.push(bytes(raw))
                continue

            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict):
                await ws.send(json.dumps({"type": "error", "data": "消息必须是 JSON 对象"}, ensure_ascii=False))
                continue
            t = msg.get("type")

            if t == "start":
                if not _loading and not (ears.ready and mouth.ready):
                    _loading = True
                    asyncio.create_task(_load_and_announce())
                elif ears.ready and mouth.ready:
                    await ws.send(json.dumps({"type": "ready", "engines": _engines()}, ensure_ascii=False))

            elif t == "audio":
                if ears.ready:
                    try:
                        ears.push(base64.b64decode(msg.get("b64") or ""))
                    except Exception as e:  # noqa: BLE001
                        print(f"[server] audio 帧异常: {e}")

            elif t == "playback":
                ears.set_playback(bool(msg.get("playing")))

            elif t == "tts.say":
                job_id = msg.get("id", 0)
                try:
                    job_id = int(job_id)
                except (TypeError, ValueError, OverflowError):
                    await ws.send(json.dumps({"type": "error", "data": "tts.say.id 必须是整数"}, ensure_ascii=False))
                    continue
                if mouth.ready:
                    mouth.say(job_id, str(msg.get("text") or ""))
                else:
                    # 引擎没就绪也会发生:打字路径可能在 ready 之前就要求朗读。
                    # 必须回一个 tts.end —— 前端 _openJobs 只有收到结束才归位,
                    # 否则这一轮永远停在 SPEAKING。顺手把加载踢起来,下一句就能出声。
                    if not _loading:
                        _loading = True
                        asyncio.create_task(_load_and_announce())
                    emit({"type": "tts.end", "id": job_id, "seq": 0,
                          "cancelled": True, "ms": {"synth": 0}})
                    emit({"type": "info", "data": "TTS 未就绪,这一句先跳过朗读(模型加载中)"})

            elif t == "tts.cancel":
                mouth.cancel()

            elif t == "reset_vad":
                ears.reset_segment()

            elif t == "config":
                try:
                    data = CONFIG.apply_engine_config(msg.get("data", {})) or {}
                except ValueError as e:
                    await ws.send(json.dumps({"type": "error", "data": str(e)}, ensure_ascii=False))
                    continue
                ears.configure(data)
                if isinstance(data.get("tts"), dict):
                    mouth.set_speed(data["tts"].get("speed"))
                    # RVC:即时热应用可热改参数(移调/检索比/保护等),换模型/开关仍需重启
                    rvc_patch = data["tts"].get("rvc")
                    if isinstance(rvc_patch, dict):
                        apply = getattr(getattr(mouth, "tts", None), "apply_runtime_params", None)
                        # 以合并后的最终 rvc 配置为准,缺字段由引擎默认补齐
                        final_rvc = CONFIG.get("tts", {}).get("rvc", {})
                        if callable(apply):
                            apply(final_rvc)
                await ws.send(json.dumps({"type": "config_ok"}, ensure_ascii=False))

            elif t == "status":
                await ws.send(json.dumps({"type": "ready", "engines": _engines()}, ensure_ascii=False))

            elif t == "ping":
                await ws.send(json.dumps({"type": "pong"}, ensure_ascii=False))

    except websockets.ConnectionClosed:
        pass
    finally:
        sender.cancel()
        _clients.discard(q)
        mouth.cancel()
        ears.reset_segment()
        print(f"[server] 前端断开(剩 {len(_clients)})")


async def _load_and_announce():
    global _loading
    try:
        await _do_load()
        emit({"type": "ready", "engines": _engines()})
        print(f"[server] 引擎就绪:{_engines()}")
    except Exception as e:  # noqa: BLE001
        emit({"type": "error", "data": f"本地语音引擎初始化失败:{e}"})
        print(f"[server] 引擎初始化失败:{e}")
    finally:
        _loading = False


async def main():
    global _loop
    _loop = asyncio.get_running_loop()
    # 宿主 Electron 异常退出(强杀/崩溃/注销)时让本服务与 RVC 子进程自行了断,不留孤儿
    try:
        from .parent_watchdog import start_parent_watchdog
        if start_parent_watchdog():
            print("[server] 已启动父进程监控(Electron 异常退出时自动收进程树)")
    except Exception as e:  # noqa: BLE001
        print(f"[server] 父进程监控启动失败(忽略): {e}")
    host = CONFIG.get("host", "127.0.0.1")
    port = int(CONFIG.get("port", 8797))
    async with websockets.serve(handler, host, port, max_size=8 * 1024 * 1024,
                                compression=None, ping_interval=20):
        print(f"[server] LOCAL_PIPELINE_READY protocol={PROTOCOL} ws://{host}:{port}")
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
