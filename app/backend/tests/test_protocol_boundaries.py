# -*- coding: utf-8 -*-
"""离线协议与缓冲回归:不调用模型加载、网络或真实音频设备。"""
import asyncio
import copy
import json
import os
import sys
import unittest

import numpy as np
from types import SimpleNamespace
from unittest.mock import Mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import server_v2 as server
from app.config import CONFIG, DEFAULTS
from app.ears import Ears


class FakeWs:
    def __init__(self, frames):
        self.frames = iter(frames)
        self.messages = []

    async def send(self, raw):
        self.messages.append(json.loads(raw))

    def __aiter__(self):
        return self

    async def __anext__(self):
        await asyncio.sleep(0)
        try:
            return next(self.frames)
        except StopIteration:
            raise StopAsyncIteration from None


class TestProtocolBoundaries(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.saved = (server.AUTH_TOKEN, server.ears, server.mouth,
                      server._loading, server._loop, copy.deepcopy(CONFIG.data))
        server.AUTH_TOKEN = ""
        server.ears = SimpleNamespace(ready=False, asr=None, push=Mock(),
                                      configure=Mock(), reset_segment=Mock())
        server.mouth = SimpleNamespace(ready=False, tts=None, say=Mock(),
                                       cancel=Mock(), set_speed=Mock())
        # pre-ready 的广播仍走真实队列,但禁止任何加载任务(可能下载模型)。
        server._loading = True
        server._loop = asyncio.get_event_loop()
        CONFIG.data = copy.deepcopy(DEFAULTS)

    def tearDown(self):
        (server.AUTH_TOKEN, server.ears, server.mouth,
         server._loading, server._loop, CONFIG.data) = self.saved

    async def transact(self, payload):
        ws = FakeWs([payload, '{"type":"ping"}'])
        await server.handler(ws)
        self.assertTrue(any(m["type"] == "pong" for m in ws.messages),
                        "坏输入不得使连接在后续 ping 前终止")
        self.assertEqual(len(server._clients), 0)
        return ws.messages

    async def test_non_object_json_rejected_without_disconnect(self):
        for raw in ("[]", "null", "true", '"text"', "3"):
            with self.subTest(raw=raw):
                messages = await self.transact(raw)
                self.assertTrue(any(m["type"] == "error" for m in messages))

    async def test_bad_config_rejected_atomically(self):
        for patch in ([1], None, {"tts": []}, {"asr": "bad"},
                      {"tts": {"rvc": []}}, {"preroll_ms": "oops"},
                      {"silence_ms": -1}, {"partial_ms": float("inf")},
                      {"vad_threshold": 2}, {"bargein_ms": True},
                      {"sample_rate": 24000}, {"tts": {"speed": 0}}):
            with self.subTest(patch=patch):
                before = copy.deepcopy(CONFIG.data)
                raw = json.dumps({"type": "config", "data": patch})
                messages = await self.transact(raw)
                self.assertTrue(any(m["type"] == "error" for m in messages))
                self.assertEqual(CONFIG.data, before)
                server.ears.configure.assert_not_called()

    async def test_valid_config_only_passes_engine_fields(self):
        patch = {"preroll_ms": "0", "partial_ms": 0, "api_key": "synthetic",
                 "tts": {"speed": "1.2", "api_key": "synthetic"}}
        messages = await self.transact(json.dumps({"type": "config", "data": patch}))
        self.assertTrue(any(m["type"] == "config_ok" for m in messages))
        applied = server.ears.configure.call_args.args[0]
        self.assertEqual(applied["preroll_ms"], 0)
        self.assertNotIn("api_key", applied)
        self.assertNotIn("api_key", applied["tts"])
        self.assertEqual(CONFIG.data["tts"]["speed"], 1.2)

    async def test_odd_pcm_frame_rejected_before_engine(self):
        server.ears.ready = True
        messages = await self.transact(b"\x00")
        self.assertTrue(any(m["type"] == "error" for m in messages))
        server.ears.push.assert_not_called()

    async def test_invalid_tts_id_does_not_disconnect(self):
        server.mouth.ready = True
        messages = await self.transact('{"type":"tts.say","id":"bad","text":"test"}')
        self.assertTrue(any(m["type"] == "error" for m in messages))
        server.mouth.say.assert_not_called()

    async def test_pre_ready_tts_always_finishes_without_model_load(self):
        messages = await self.transact('{"type":"tts.say","id":99,"text":"test"}')
        end = next(m for m in messages if m["type"] == "tts.end")
        self.assertEqual(end["id"], 99)
        self.assertTrue(end["cancelled"])
        server.mouth.say.assert_not_called()


class TestPrerollBuffer(unittest.TestCase):
    def test_zero_preroll_does_not_accumulate_pcm_history(self):
        ears = Ears(lambda _obj: None)
        ears.configure({"preroll_ms": 0})
        ears.asr = SimpleNamespace(vad=SimpleNamespace(is_speech=lambda _frame: False))
        ears.ready = True
        for _ in range(100):
            ears.push(bytes(1024))
        self.assertEqual(ears._pre.size, 0)

    def test_continuous_speech_is_cut_at_30_seconds(self):
        decoded = []
        ears = Ears(lambda _obj: None)
        ears.asr = SimpleNamespace(vad=SimpleNamespace(is_speech=lambda _frame: True))
        ears.configure({"preroll_ms": 0})
        ears.ready = True
        ears._decode_async = lambda seg, final, seg_id=0: decoded.append(len(seg)) if final else None
        frame = (np.ones(512, dtype=np.int16) * 800).tobytes()
        for _ in range(int(31 * 16000 / 512) + 4):
            ears.push(frame)
        self.assertTrue(decoded, "连续人声超过 30 秒应切开并送去识别")
        self.assertLessEqual(max(decoded), 16000 * 30 + 512)
        self.assertLess(ears._seg.size, 16000 * 30)

    def test_enabled_preroll_stays_bounded(self):
        ears = Ears(lambda _obj: None)
        ears.configure({"preroll_ms": 64})
        ears.asr = SimpleNamespace(vad=SimpleNamespace(is_speech=lambda _frame: False))
        ears.ready = True
        for _ in range(100):
            ears.push(bytes(1024))
        self.assertEqual(ears._pre.size, 1024)
