# -*- coding: utf-8 -*-
"""Ears:耳朵服务(Silero VAD 切段 + SenseVoice 段级解码)。

重构定位(P1):Python 不再是"大脑",只做**音频 -> 文字**。
无历史、无提示词、无 LLM、不碰麦克风设备(音频由渲染层经 WS 送入)。

与 v1 `pipeline.py` 的关键差异:
1. 音频来源从 sounddevice 回调改为 WS 帧(`push`),浏览器侧的
   echoCancellation / noiseSuppression / autoGainControl 因此得以生效;
2. 回声规避从"AI 说话期间丢弃 ASR 文本"改为**按段落起音时机判定**:
   段若在播放期间起音,仅当播放停止后仍有 >= 250ms 实声才上报。
   段内音频始终完整累积,所以打断时用户那句话不再被丢弃(无需重说);
3. pre-roll:非播放期起音时把最近 ~0.8s 缓冲并入段首,首字不被切掉;
4. 段内 partial 解码:每 ~0.8s 廉价解码一次当前段,仅用于字幕实时上屏。
"""
import threading
import time

import numpy as np

from .config import CONFIG

SR = 16000
# 段在播放期间起音时,播放停止后需要多少实声才认作用户真话(抗残余回声)
ACCEPT_AFTER_PLAYOFF = int(SR * 0.25)
# 单段最长 30 秒。一直有人声时强制切开,避免识别缓冲无限增长。
MAX_SEG = SR * 30


class Ears:
    def __init__(self, emit):
        """emit(dict):线程安全的事件投递(由 server 注入)。"""
        self.emit = emit
        self.ready = False
        self.asr = None

        self._lock = threading.Lock()        # 只护缓冲区(VAD 热路径)
        self._dec_lock = threading.Lock()    # 护 recognizer 调用
        self._dec_busy = threading.Lock()    # partial 解码去重(非阻塞抢)

        self._win = 512
        self._buf = np.zeros(0, np.float32)
        self._seg = np.zeros(0, np.float32)
        self._in_speech = False
        self._silence = 0
        self._min_speech = int(SR * 0.3)
        self._sil_lim = int(SR * float(CONFIG.get("silence_ms", 600)) / 1000)

        # 播放状态由渲染层上报(唯一真相源)
        self._playing = False
        self._playing_at_seg_start = False
        self._voiced_off = 0
        self._bargein_run = 0
        self._bargein_fired = False
        self._bargein_need = max(1, int(CONFIG.get("bargein_ms", 220) / (1000.0 * self._win / SR)))

        self._pre = np.zeros(0, np.float32)
        self._pre_frames = int(SR * float(CONFIG.get("preroll_ms", 800)) / 1000)

        self._seg_seq = 0
        self._partial_ms = int(CONFIG.get("partial_ms", 800))
        self._last_partial = 0.0
        self._vad_threshold = float(CONFIG.get("vad_threshold", 0.5))

    # ---------- 生命周期 ----------
    def load(self):
        """懒加载 ASR(首次触发模型下载)。"""
        if self.asr is None:
            from .asr import SenseVoiceASR
            self.asr = SenseVoiceASR()
            self._win = int(getattr(self.asr, "_win", 512))
            self._bargein_need = max(1, int(CONFIG.get("bargein_ms", 220) / (1000.0 * self._win / SR)))
        self.ready = True
        return {"asr": "sensevoice-small-int8", "win": self._win}

    def configure(self, patch: dict):
        """仅引擎参数(不含凭据/提示词)。"""
        if patch.get("silence_ms") is not None:
            self._sil_lim = int(SR * float(patch["silence_ms"]) / 1000)
        if patch.get("preroll_ms") is not None:
            self._pre_frames = int(SR * float(patch["preroll_ms"]) / 1000)
        if patch.get("partial_ms") is not None:
            self._partial_ms = int(float(patch["partial_ms"]))
        if patch.get("bargein_ms") is not None:
            self._bargein_need = max(1, int(float(patch["bargein_ms"]) / (1000.0 * self._win / SR)))
        if patch.get("vad_threshold") is not None:
            self._vad_threshold = float(patch["vad_threshold"])
            # 热更新要真正落到运行中的 VAD 模型,否则阈值改了不生效
            if self.asr is not None:
                try:
                    self.asr.set_vad_threshold(self._vad_threshold)
                except Exception as e:  # noqa: BLE001
                    print(f"[ears] 热更新 VAD 阈值失败: {e}")

    def set_playback(self, playing: bool):
        with self._lock:
            playing = bool(playing)
            if playing != self._playing:
                self._playing = playing
                if not playing:
                    self._bargein_run = 0

    def reset_segment(self):
        """丢弃当前未完成段(渲染层归位时用)。"""
        with self._lock:
            self._seg = np.zeros(0, np.float32)
            self._in_speech = False
            self._silence = 0
            self._voiced_off = 0
            self._bargein_run = 0
            self._bargein_fired = False
        self._reset_vad_state()

    def _reset_vad_state(self):
        try:
            if self.asr is not None:
                self.asr.vad.reset()
        except Exception:  # noqa: BLE001  (不同 sherpa-onnx 版本 API 有差异)
            pass

    # ---------- 音频入口 ----------
    def push(self, pcm: bytes):
        """喂 16k s16le mono PCM(长度不限,通常 ~64ms)。"""
        if not self.ready or self.asr is None:
            return
        frames = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        if frames.size == 0:
            return

        segments = []          # [(seg_id, seg)] 待解码的完整段
        fire_bargein = False
        partial = None
        speech_edge = None     # 仅在 VAD 状态翻转时上报,避免每帧一个事件

        with self._lock:
            # [-0:] 等于整个数组:关闭 pre-roll 时必须清空,否则 PCM 历史无界增长。
            self._pre = (np.concatenate([self._pre, frames])[-self._pre_frames:]
                         if self._pre_frames > 0 else np.zeros(0, np.float32))
            self._buf = np.concatenate([self._buf, frames])

            while len(self._buf) >= self._win:
                w = self._buf[: self._win]
                self._buf = self._buf[self._win:]
                voiced = bool(self.asr.vad.is_speech(w))

                if voiced:
                    if not self._in_speech:
                        self._in_speech = True
                        speech_edge = True
                        self._seg_seq += 1
                        self._playing_at_seg_start = self._playing
                        self._voiced_off = 0
                        self._bargein_fired = False
                        self._silence = 0
                        # 非播放期起音:带上 pre-roll,避免首字被切
                        self._seg = np.zeros(0, np.float32) if self._playing else self._pre.copy()
                    self._silence = 0
                    self._seg = np.concatenate([self._seg, w])
                    if self._playing:
                        self._bargein_run += 1
                        if self._bargein_run >= self._bargein_need and not self._bargein_fired:
                            self._bargein_fired = True
                            fire_bargein = True
                    else:
                        self._bargein_run = 0
                        self._voiced_off += self._win
                    if len(self._seg) >= MAX_SEG:
                        accept = (not self._playing_at_seg_start) or self._voiced_off >= ACCEPT_AFTER_PLAYOFF
                        if accept and len(self._seg) >= self._min_speech:
                            segments.append((self._seg_seq, self._seg))
                        self._seg = np.zeros(0, np.float32)
                        self._seg_seq += 1
                        self._playing_at_seg_start = self._playing
                        self._voiced_off = 0
                        self._silence = 0
                    continue

                if not self._in_speech:
                    continue

                # 静音窗:并入段尾(保留自然收尾),累计静音判停
                self._silence += self._win
                self._seg = np.concatenate([self._seg, w])
                if self._silence >= self._sil_lim:
                    if len(self._seg) >= self._min_speech:
                        accept = (not self._playing_at_seg_start) or self._voiced_off >= ACCEPT_AFTER_PLAYOFF
                        if accept:
                            segments.append((self._seg_seq, self._seg))
                    self._seg = np.zeros(0, np.float32)
                    self._in_speech = False
                    self._silence = 0
                    self._bargein_fired = False
                    speech_edge = False

            if self._in_speech and self._partial_ms > 0:
                # AI 正在说且尚未确认真打断 -> 不做 partial,免得回声残渣把回答字幕顶掉
                if not (self._playing and not self._bargein_fired):
                    now = time.time()
                    if (now - self._last_partial) * 1000 >= self._partial_ms and len(self._seg) > int(SR * 1.0):
                        self._last_partial = now
                        partial = self._seg.copy()

        if fire_bargein:
            self.emit({"type": "bargein"})
        if speech_edge is not None:
            self.emit({"type": "speech", "speaking": bool(speech_edge)})
        if partial is not None:
            self._decode_async(partial, final=False)
        for seg_id, seg in segments:
            self._decode_async(seg, final=True, seg_id=seg_id)

    # ---------- 解码 ----------
    def _decode_async(self, seg, final: bool, seg_id: int = 0):
        """解码放独立线程。partial 抢不到锁就跳过;**final 必须等到锁**(否则定稿被丢)。"""
        if not final and self._dec_busy.locked():
            return
        t0 = time.time()

        def run():
            self._dec_busy.acquire(blocking=True)
            try:
                text, emo = self.decode_now(seg)
                if not text:
                    return
                if final:
                    self.emit({
                        "type": "asr.final", "id": seg_id, "text": text, "emotion": emo,
                        "ms": {"decode": int((time.time() - t0) * 1000)},
                    })
                    self._reset_vad_state()
                else:
                    self.emit({"type": "asr.partial", "text": text})
            except Exception as e:  # noqa: BLE001
                print(f"[ears] decode: {e}")
            finally:
                try:
                    self._dec_busy.release()
                except RuntimeError:
                    pass

        threading.Thread(target=run, daemon=True).start()

    def decode_now(self, seg):
        """同步解码一段音频 -> (text, emotion)。"""
        with self._dec_lock:
            return self.asr.decode(seg)
