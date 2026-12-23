# -*- coding: utf-8 -*-
"""Mouth:嘴服务(TTS 单 worker 合成队列)。

重构定位(P1):Python 只做**文字 -> 音频**,不持有对话状态。
LLM 由渲染层/主进程流式产出句子,每句一个 `say(id, text)` 入队。

为什么单 worker 串行:CosyVoice2 推理非线程安全,且并发合成会争抢显存。
串行不再是关键路径 —— LLM 生成、TTS 合成、音频播放已三段流水线化
(v1 里 LLM 与 TTS 同线程串行,合成慢时会把生成堵住)。
"""
import base64
import queue
import threading
import time

from .text_norm import normalize

# 句子边界:这里只是**长度兜底**,不再做细粒度分句。
# 真正的分句由渲染层 sentence-chunker.js 负责(那里有词边界保护、首段短/后续长的门槛控制)。
# 若这里仍用低门槛再切一刀,会把上游切好的段二次切碎、切点也不看词边界。
# 阈值取到 40/60:上游产出的段最长约 hi(30~48)+ 少量前瞻,基本一次性通过,不会被再切。
_STRONG = "。！？!?…;；\n"
_WEAK = "，、：:"
_LO = 40
_HI = 60


def split_sentences(text: str, lo: int = _LO, hi: int = _HI):
    """整段文本 -> 适合逐句合成的片段列表(纯函数,单测覆盖)。"""
    out, buf = [], ""
    for ch in text or "":
        buf += ch
        if len(buf) >= hi or (ch in _STRONG and len(buf) >= 2) or (ch in _WEAK and len(buf) >= lo):
            if buf.strip():
                out.append(buf)
            buf = ""
    if buf.strip():
        out.append(buf)
    return out



class Mouth:
    def __init__(self, emit):
        self.emit = emit
        self.ready = False
        self.tts = None
        self.q: "queue.Queue[tuple]" = queue.Queue()
        self._stop = threading.Event()      # 中断当前合成
        self._discard = False               # 打断后丢弃旧任务的结果
        self._worker = None

    def load(self):
        if self.tts is None:
            from .tts import create_tts, out_sr
            self.tts = create_tts()
            self.sample_rate = out_sr(int(getattr(self.tts, "sample_rate", 16000) or 16000))
        self.ready = True
        if self._worker is None or not self._worker.is_alive():
            self._worker = threading.Thread(target=self._loop, daemon=True, name="mouth")
            self._worker.start()
        return {"tts": self.tts.name, "sr": self.sample_rate}


    # ---------- 外部控制 ----------
    def say(self, job_id, text: str):
        if not text:
            self.emit({"type": "tts.end", "id": job_id, "seq": 0})
            return
        self._stop.clear()
        self.q.put(("say", int(job_id), text))

    def cancel(self):
        """打断:清空未合成队列 + 中断当前合成 + 丢弃在途结果。"""
        self._discard = True
        try:
            while True:
                self.q.get_nowait()
        except queue.Empty:
            pass
        self._stop.set()
        try:
            if self.tts is not None:
                self.tts.stop()
        except Exception:  # noqa: BLE001
            pass

    def set_speed(self, speed):
        if self.tts is not None and hasattr(self.tts, "speed"):
            try:
                self.tts.speed = float(speed)
            except (TypeError, ValueError):
                pass

    # ---------- worker ----------
    def _loop(self):
        while True:
            item = self.q.get()
            kind, job_id, payload = item
            if kind != "say":
                continue
            self._discard = False
            t0 = time.time()
            seq = 0
            began = False
            try:
                # 先文本规范化(数字/英文/符号 -> 中文),避免被模型当 OOV 静默丢弃;
                # 再逐句合成:每句一次 callback,边生成边推流;打断可在句间立刻退出
                normed = normalize(payload)
                for sent in split_sentences(normed):
                    if self._discard or self._stop.is_set():
                        break
                    for pcm in self.tts.synth_stream(sent):
                        if self._discard or self._stop.is_set():
                            break
                        if not pcm:
                            continue
                        if not began:
                            began = True
                            self.emit({
                                "type": "tts.begin", "id": job_id,
                                "sr": int(self.sample_rate), "channels": 1,
                            })
                        self.emit({
                            "type": "tts.audio", "id": job_id, "seq": seq,
                            "b64": base64.b64encode(pcm).decode("ascii"),
                        })
                        seq += 1
            except Exception as e:  # noqa: BLE001
                print(f"[mouth] synth: {e}")
                self.emit({"type": "error", "data": f"TTS 合成失败:{e}"})
            self.emit({
                "type": "tts.end", "id": job_id, "seq": seq,
                "ms": {"synth": int((time.time() - t0) * 1000)},
                "cancelled": bool(self._discard or self._stop.is_set()),
            })
