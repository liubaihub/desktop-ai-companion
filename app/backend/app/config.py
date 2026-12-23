# -*- coding: utf-8 -*-
"""后端配置:优先读 backend/config.json,可被客户端 config 消息热覆盖。"""
import json
import math
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.path.join(ROOT, "config.json")

DEFAULTS = {
    "host": "127.0.0.1",          # 仅回环,不出网
    "port": 8797,
    "models_dir": os.path.join(ROOT, "models"),
    "sample_rate": 16000,
    "block_ms": 60,                # 采集块大小
    "silence_ms": 600,             # 判停防抖:连续静音 >= 0.6s 视为说完(规格值)
    "bargein_ms": 220,             # 打断防抖:AI 说话中持续人声 >= 0.22s 才打断(防扬声器回声误触)
    "vad_threshold": 0.5,
    # ---- v2(耳/嘴服务)专用 ----
    "preroll_ms": 800,             # 起音前缓冲:打断/首字不被切掉
    "partial_ms": 800,             # 段内 mid-speech 廉价解码间隔(仅用于字幕实时上屏),0 = 关闭
    "tts": {
        "engine": "auto",          # auto | sherpa | cosyvoice2 | rvc
        "model": "vits-zh-hf-fanchen-C",  # sherpa VITS 模型包名(换音色库):fanchen-C 187 音色 / theresa 804 / eula 804 / aishell3 174
        "voice": 0,                # sherpa: speaker id;cosyvoice: 音色名
        "ref_audio": "",           # cosyvoice2 零样本克隆参考音频(5-10s wav)
        "speed": 1.0,
        "output_sr": 0,            # 0 = 按模型原生采样率输出(v2 推荐,省一次重采样)
        # ---- RVC 变声(声音→声音):基座仍是上面的 sherpa VITS,输出前多一道变声 ----
        "rvc": {
            "enabled": False,      # true = 助手回复用 RVC 目标音色(需先跑 setup-rvc.ps1)
            "model": "haoshengyin",           # backend/models/rvc/<此名>/
            "api_url": "http://127.0.0.1:5050",
            "device": "cpu:0",     # 有 N 卡且装了 CUDA torch 时改 cuda:0(快几十倍)
            "autostart": True,     # 后端自动拉起变声服务(rvc-python 自带 FastAPI)
            "f0up_key": 0,         # 半音移调:想要更低沉可 -1 ~ -3
            "index_rate": 0.5,     # 检索特征混合比:越高越贴近目标音色(0~1)
            "protect": 0.33,       # 保护清辅音/气声,防电音
            "rms_mix_rate": 1.0,   # 音量包络混合
            "filter_radius": 3,    # 音高中值滤波半径
            "output_sr": 0,        # 0 = 按模型原生(v2=40k / v1=48k)
            "startup_timeout": 240,
        },
    },
    # hr_* 是 sherpa-onnx 的「同音字/近音字替换器」(可选):按拼音规则把识别结果里的
    # 错词换成正确词。需 lexicon(汉字→拼音) + rule_fsts(规则,须用 pynini 生成)两件套;
    # Windows 上装不了 pynini,故默认留空 = 不启用。用法见 docs/语音识别热词与纠错.md
    "asr": {
        "model_subdir": "sensevoice",
        "vad_file": "silero_vad.onnx",
        "hr_lexicon": "",
        "hr_rule_fsts": "",
        "hr_dict_dir": "",
    },
}


def _deep_merge(base, patch):
    out = dict(base)
    for k, v in (patch or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


class Config:
    def __init__(self):
        self.data = dict(DEFAULTS)
        if os.path.exists(CONFIG_PATH):
            try:
                with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                    self.data = _deep_merge(self.data, json.load(f))
            except Exception as e:  # noqa: BLE001
                print(f"[config] 读取失败,使用默认: {e}")

    def __getitem__(self, k):
        return self.data.get(k)

    def get(self, k, default=None):
        return self.data.get(k, default)

    # v2:客户端可热覆盖的**仅引擎参数**白名单(提示词/API Key 一律不过网,大脑在 Electron)
    ENGINE_KEYS = {
        "silence_ms", "bargein_ms", "preroll_ms", "partial_ms", "vad_threshold",
        "sample_rate", "block_ms", "tts", "asr",
    }

    def apply_engine_config(self, patch: dict):
        """v2 热配置:只接受音频引擎参数。"""
        if not isinstance(patch, dict):
            raise ValueError("config.data 必须是对象")
        allowed = {k: v for k, v in patch.items() if k in self.ENGINE_KEYS}
        # 先完整验证再合入,避免坏数值留在全局配置并使后续初始化持续失败。
        for key in ("silence_ms", "bargein_ms", "preroll_ms", "partial_ms", "block_ms", "sample_rate", "vad_threshold"):
            if key not in allowed:
                continue
            raw = allowed[key]
            try:
                value = float(raw)
            except (TypeError, ValueError, OverflowError):
                raise ValueError(f"{key} 必须是有限数值") from None
            if isinstance(raw, bool) or not math.isfinite(value) or value < 0:
                raise ValueError(f"{key} 必须是非负有限数值")
            if key == "vad_threshold" and value > 1:
                raise ValueError("vad_threshold 必须在 0 到 1 之间")
            if key == "sample_rate" and value != 16000:
                raise ValueError("音频输入采样率必须是 16000")
            allowed[key] = value
        for key in ("tts", "asr"):
            if key in allowed and not isinstance(allowed[key], dict):
                raise ValueError(f"{key} 必须是对象")
        if isinstance(allowed.get("tts"), dict):
            allowed["tts"] = {
                k: v for k, v in allowed["tts"].items()
                if k in {"engine", "model", "voice", "speed", "ref_audio", "output_sr", "rvc"}
            }
            tts = allowed["tts"]
            if "rvc" in tts and not isinstance(tts["rvc"], dict):
                raise ValueError("tts.rvc 必须是对象")
            if "speed" in tts:
                try:
                    speed = float(tts["speed"])
                except (TypeError, ValueError, OverflowError):
                    raise ValueError("tts.speed 必须是正有限数值") from None
                if isinstance(tts["speed"], bool) or not math.isfinite(speed) or speed <= 0:
                    raise ValueError("tts.speed 必须是正有限数值")
                tts["speed"] = speed
        if allowed:
            self.data = _deep_merge(self.data, allowed)
        return allowed


    @property
    def models_dir(self):
        d = self.get("models_dir")
        os.makedirs(d, exist_ok=True)
        return d


CONFIG = Config()
