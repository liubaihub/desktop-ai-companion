# -*- coding: utf-8 -*-
"""ASR:sherpa-onnx + SenseVoiceSmall(int8) + Silero VAD。

规格符合性与优化:
· SenseVoiceSmall 本体是**非流式**识别模型(原方案"开启流式模式"不可行)。
  优化:Silero VAD 实时切段 + 段级 SenseVoice 解码 —— 判停由 VAD 的
  min_silence_duration=0.6s 直接保证(规格防抖值),说话中亦可先上屏中期文本;
· SenseVoice 内建情绪标签(<|HAPPY|> 等),解析为 emotion 上报;
· 采集持续运行,模型常驻内存,段级解码毫秒级返回。
"""
import os
import re
import tarfile
import threading
import urllib.request

import numpy as np

from .config import CONFIG

SENSE_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
    "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2"
)
# hf-mirror 直连文件(实测 ~350KB/s,优先);失败回落 GitHub Release tarball(经镜像)
HF_BASE = (
    "https://hf-mirror.com/csukuangfj/"
    "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main"
)
MIRRORS = [
    "https://gh-proxy.com/{url}",
    "https://ghproxy.net/{url}",
    "{url}",
]

EMO_MAP = {
    "HAPPY": "happy", "SAD": "sad", "ANGRY": "angry",
    "NEUTRAL": "neutral", "FEARFUL": "surprised", "DISGUSTED": "angry",
    "SURPRISED": "surprised",
}
TAG_RE = re.compile(r"<\|[A-Z_]+\|>")


def download(url: str, dest: str, desc: str, mirrors: list[str] | None = None):
    if os.path.exists(dest):
        return
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    last_err = None
    for mk in (mirrors or MIRRORS):
        real = mk.format(url=url)
        try:
            print(f"[asr] 下载 {desc}: {real[:90]}...")
            req = urllib.request.Request(real, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=90) as resp, open(dest + ".part", "wb") as f:
                total = int(resp.headers.get("Content-Length") or 0)
                done = 0
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    f.write(chunk)
                    done += len(chunk)
                    if total:
                        print(f"\r[asr] {desc} {done * 100 // max(total, 1)}%", end="", flush=True)
            os.replace(dest + ".part", dest)
            print(f"\n[asr] {desc} 完成")
            return
        except Exception as e:  # noqa: BLE001
            last_err = e
            print(f"\n[asr] 镜像失败: {e}")
    raise RuntimeError(f"下载失败({desc}): {last_err}")


def ensure_models() -> dict:
    """确保 SenseVoice + Silero VAD 就绪,返回路径;缺失自动经镜像下载。"""
    mdir = os.path.join(CONFIG.models_dir, CONFIG.get("asr", {}).get("model_subdir", "sensevoice"))
    os.makedirs(mdir, exist_ok=True)
    model = os.path.join(mdir, "model.int8.onnx")
    tokens = os.path.join(mdir, "tokens.txt")
    vad = os.path.join(CONFIG.models_dir, CONFIG.get("asr", {}).get("vad_file", "silero_vad.onnx"))

    if not (os.path.exists(model) and os.path.exists(tokens)):
        hf_ok = False
        try:  # 优先 hf-mirror 直连单文件(快,不套 GitHub 镜像前缀)
            download(f"{HF_BASE}/model.int8.onnx", model, "SenseVoiceSmall int8 (~230MB)",
                     mirrors=["{url}"])
            download(f"{HF_BASE}/tokens.txt", tokens, "tokens.txt", mirrors=["{url}"])
            hf_ok = True
        except Exception as e:  # noqa: BLE001
            print(f"[asr] hf-mirror 失败,回落 GitHub tarball: {e}")
            for p in (model, tokens):
                try:
                    os.remove(p)
                except OSError:
                    pass
        if not hf_ok:
            tb = os.path.join(CONFIG.models_dir, "sensevoice.tar.bz2")
            download(SENSE_URL, tb, "SenseVoiceSmall tarball")
            with tarfile.open(tb, "r:bz2") as t:
                t.extractall(CONFIG.models_dir)
            src = os.path.join(CONFIG.models_dir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17")
            for f in ("model.int8.onnx", "tokens.txt"):
                os.replace(os.path.join(src, f), os.path.join(mdir, f))
            try:
                os.remove(tb)
            except OSError:
                pass
    if not os.path.exists(vad):
        download(
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
            vad, "Silero VAD (~2MB)",
        )
    return {"model": model, "tokens": tokens, "vad": vad}


class SenseVoiceASR:
    """Silero VAD 窗口检测 + 自研 0.6s 静音切段 + SenseVoice 段级解码。

    (sherpa-onnx 1.13.x 移除了高层切段队列,切段器按规格内建:
     连续静音 >= silence_ms 判停合段 —— 与原方案语义一致且更可控。)
    """

    def __init__(self):
        import sherpa_onnx

        paths = ensure_models()
        asr_cfg = CONFIG.get("asr", {}) or {}
        # language 默认是 auto —— 噪声/气音上会识别出英文(真机实测吐过 "Yeah."),
        # 锁成 zh 能明显减少这类跨语言幻觉;需要多语种时改 config 的 asr.language 即可。
        self.language = str(asr_cfg.get("language", "zh") or "zh")
        # 可选:同音字/近音字替换器(sherpa-onnx hr_*)。默认不开,原因见 _homophone_kwargs。
        self.homophone_enabled = False
        hr = self._homophone_kwargs(asr_cfg)
        try:
            self.recog = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=paths["model"], tokens=paths["tokens"],
                use_itn=True, num_threads=2,
                language=self.language,
                **hr,
            )
            self.homophone_enabled = bool(hr)
            if hr:
                print(f"[asr] 同音字替换器已启用: {hr}")
        except Exception as e:  # noqa: BLE001
            if not hr:
                raise
            # 配错路径/文件损坏都不该让整个语音链路挂掉 —— 退回原生识别,并把原因打到日志
            print(f"[asr] 同音字替换器加载失败,已回退原生识别: {type(e).__name__}: {e}")
            self.recog = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=paths["model"], tokens=paths["tokens"],
                use_itn=True, num_threads=2,
                language=self.language,
            )
        self._vad_model_path = paths["vad"]
        self.vad = sherpa_onnx.VadModel.create(
            sherpa_onnx.VadModelConfig(
                silero_vad=sherpa_onnx.SileroVadModelConfig(
                    model=self._vad_model_path,
                    threshold=CONFIG.get("vad_threshold", 0.5),
                ),
                sample_rate=16000,
            )
        )
        self._win = int(self.vad.window_size())        # 512 样本
        self._buf = np.zeros(0, np.float32)            # 待检窗口缓冲
        self._seg = np.zeros(0, np.float32)            # 当前语音段
        self._in_speech = False
        self._silence = 0
        self._silence_limit = int(16000 * CONFIG.get("silence_ms", 600) / 1000)
        self._min_speech = int(16000 * 0.3)
        self._lock = threading.Lock()
        self._dec_lock = threading.Lock()

    @staticmethod
    def _homophone_kwargs(asr_cfg: dict) -> dict:
        """可选的同音字/近音字替换器参数(sherpa-onnx 的 ``hr_*``)。

        为什么默认关闭:规则文件 ``rule.fst`` 必须用 pynini 生成,而 pynini 官方**只提供
        Linux 轮子**(Windows 上 pip 直接报 no matching distribution),本机无法就地生成。
        官方给了一条 Colab 路子,生成后把文件放进 ``backend/models/`` 并在
        ``backend/config.json`` 里配好路径即可启用 —— 生成方法与注意事项见
        ``docs/语音识别热词与纠错.md``。

        要求 ``lexicon``(汉字→拼音)+ ``rule_fsts``(拼音→正确词)两件到位;任一缺失或
        文件不存在就返回 ``{}`` 保持原生识别(实测空值传入 from_sense_voice 是安全 no-op)。
        路径支持相对 backend 根目录,便于把文件跟着项目走。
        """
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

        def resolve(v) -> str:
            p = str(v or "").strip()
            if not p:
                return ""
            if not os.path.isabs(p):
                p = os.path.join(root, p)
            return p if os.path.exists(p) else ""

        lexicon = resolve(asr_cfg.get("hr_lexicon", ""))
        rule_fsts = resolve(asr_cfg.get("hr_rule_fsts", ""))
        if not lexicon or not rule_fsts:
            return {}
        out = {"hr_lexicon": lexicon, "hr_rule_fsts": rule_fsts}
        dict_dir = resolve(asr_cfg.get("hr_dict_dir", ""))
        if dict_dir:
            out["hr_dict_dir"] = dict_dir
        return out

    def set_vad_threshold(self, threshold: float):
        """运行期热更新 Silero VAD 阈值(模型极小,重建成本毫秒级)。"""
        import sherpa_onnx

        self.vad = sherpa_onnx.VadModel.create(
            sherpa_onnx.VadModelConfig(
                silero_vad=sherpa_onnx.SileroVadModelConfig(
                    model=self._vad_model_path,
                    threshold=float(threshold),
                ),
                sample_rate=16000,
            )
        )

    @staticmethod
    def to_float(pcm: bytes) -> np.ndarray:
        return np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0

    def push(self, pcm: bytes):
        """喂 60ms 块;返回 (本次合段的语音段列表, 当前是否正在说话)。"""
        with self._lock:
            self._buf = np.concatenate([self._buf, self.to_float(pcm)])
            segments = []
            while len(self._buf) >= self._win:
                w = self._buf[: self._win]
                self._buf = self._buf[self._win:]
                voiced = bool(self.vad.is_speech(w))
                if voiced:
                    self._in_speech = True
                    self._silence = 0
                    self._seg = np.concatenate([self._seg, w])
                elif self._in_speech:
                    self._silence += self._win
                    self._seg = np.concatenate([self._seg, w])  # 保留段尾自然静音
                    if self._silence >= self._silence_limit:
                        if len(self._seg) >= self._min_speech:
                            segments.append(self._seg)
                        self._seg = np.zeros(0, np.float32)
                        self._in_speech = False
                        self._silence = 0
            return segments, self._in_speech

    def decode(self, seg: np.ndarray) -> tuple[str, str]:
        """语音段 -> (文本, 情绪)。段级解码,毫秒级返回。"""
        with self._dec_lock:
            stream = self.recog.create_stream()
            stream.accept_waveform(16000, seg)
            self.recog.decode_stream(stream)
        raw = stream.result.text.strip()
        emo = "neutral"
        m = re.search(r"<\|(HAPPY|SAD|ANGRY|NEUTRAL|FEARFUL|DISGUSTED|SURPRISED)\|>", raw)
        if m:
            emo = EMO_MAP.get(m.group(1), "neutral")
        raw = TAG_RE.sub("", raw)
        return raw.strip(), emo
