# -*- coding: utf-8 -*-
"""TTS 引擎抽象。

· CosyVoice2Engine:零样本音色克隆 + 流式推理(可选,需 torch/CUDA 与 cosyvoice 仓库,
  6GB 显存可跑 fp16;安装方法见 backend/README.md);
· SherpaTtsEngine:sherpa-onnx VITS 中文(自动下载 ~110MB,CPU 实时,零依赖兜底)。
`create_tts()` 按 config.tts.engine = auto|cosyvoice2|sherpa 自动落位,失败自动降级。
"""
import os
import tarfile
import threading

import numpy as np

from .asr import download
from .config import CONFIG

VITS_BASE_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models"
DEFAULT_VITS_MODEL = "vits-zh-hf-fanchen-C"


def _find_onnx(root: str):
    """返回模型目录内唯一 .onnx。不同模型包主文件名各异:fanchen-C.onnx / theresa.onnx / eula.onnx / model.onnx。"""
    import glob

    hits = glob.glob(os.path.join(root, "*.onnx"))
    return hits[0] if len(hits) == 1 else None


def out_sr(native: int) -> int:
    """目标输出采样率:tts.output_sr 为 0/缺省时按模型原生输出(v2 推荐,省一次重采样)。"""
    want = int(CONFIG.get("tts", {}).get("output_sr", 0) or 0)
    return want if want > 0 else native


def resample_to_bytes(samples: np.ndarray, sr: int, dst: int) -> bytes:
    x = np.clip(samples, -1, 1)
    if dst and sr != dst:
        n_out = int(len(x) * dst / sr)
        x = np.interp(np.linspace(0, len(x) - 1, n_out), np.arange(len(x)), x)
    return (x * 32767).astype(np.int16).tobytes()



class SherpaTtsEngine:
    name = "sherpa-vits"

    def __init__(self):
        import sherpa_onnx

        tts_cfg = CONFIG.get("tts", {}) or {}
        # 中文多说话人 VITS 模型包名:改 config.tts.model 即可换音色库
        # (fanchen-C=187 说话人 / theresa=804 / eula=804 / aishell3=174 等)
        pkg = tts_cfg.get("model") or DEFAULT_VITS_MODEL
        root = os.path.join(CONFIG.models_dir, pkg)
        model = _find_onnx(root)
        tokens = os.path.join(root, "tokens.txt")
        lexicon = os.path.join(root, "lexicon.txt")
        dict_dir = os.path.join(root, "dict")
        if not os.path.isdir(dict_dir):
            # 部分包 jieba 词典平铺在根目录;aishell3 等无 jieba 词典则省略 dict_dir
            dict_dir = root if os.path.exists(os.path.join(root, "jieba.dict.utf8")) else None
        if not model:
            tb = os.path.join(CONFIG.models_dir, f"{pkg}.tar.bz2")
            download(f"{VITS_BASE_URL}/{pkg}.tar.bz2", tb, f"VITS 中文 ({pkg})")
            with tarfile.open(tb, "r:bz2") as t:
                t.extractall(CONFIG.models_dir)
            try:
                os.remove(tb)
            except OSError:
                pass
            model = _find_onnx(root)
            if not model:
                raise RuntimeError(f"模型包 {pkg} 解压后未找到唯一 .onnx(目录 {root})")
        vits_kw = dict(model=model, lexicon=lexicon, tokens=tokens)
        if dict_dir:
            vits_kw["dict_dir"] = dict_dir
        vits = sherpa_onnx.OfflineTtsVitsModelConfig(**vits_kw)
        self.tts = sherpa_onnx.OfflineTts(
            sherpa_onnx.OfflineTtsConfig(
                model=sherpa_onnx.OfflineTtsModelConfig(vits=vits),
                # 实测 sherpa-onnx 1.13.7 的坑:max_num_sentences=1 时,
                # 若文本被切成多句,带 callback 的 generate 只产出**第一句**就停
                # ("今天天气不错,我们出去走走看夕阳。" callback 仅得 1.95s / 完整 4.43s),
                # 表现为助手永远念完半句就收口。=0 全量正常(4.5s),故此处固定 0;
                # 流式粒度改由 Mouth 按句切分保证(每句一次合成即一次 callback)。
                max_num_sentences=0,
            )
        )
        self.sid = int(tts_cfg.get("voice", 0) or 0)
        self.speed = float(tts_cfg.get("speed", 1.0))
        # 模型原生采样率(可能非 16k):热身一句探测,播放端统一 16k
        warm = self.tts.generate("好", self.sid, 1.0)
        self.sample_rate = int(warm.sample_rate)
        print(f"[tts] sherpa-vits 就绪(sr={self.sample_rate}, model={pkg}, sid={self.sid})")

    def synth_stream(self, text: str):
        """流式合成:callback 逐块产出 s16le mono PCM bytes(采样率见 self.out_sample_rate)。"""
        done = threading.Event()
        q: list[bytes] = []
        self.out_sample_rate = out_sr(self.sample_rate)

        def cb(samples: np.ndarray, progress: float) -> int:
            q.append(resample_to_bytes(samples, self.sample_rate, self.out_sample_rate))
            return 1 if done.is_set() else 0  # 非零中断(打断时置位)



        self._done = done
        import threading as _th

        def run():
            try:
                self.tts.generate(text, self.sid, self.speed, callback=cb)
            finally:
                done.set()
                q.append(b"")  # 哨兵

        _th.Thread(target=run, daemon=True).start()
        while True:
            if q:
                item = q.pop(0)
                if item == b"":
                    break
                yield item
            else:
                _th.Event().wait(0.01)

    def stop(self):
        try:
            self._done.set()
        except Exception:
            pass


class CosyVoice2Engine:
    """CosyVoice2-0.5B 零样本克隆流式 TTS(可选引擎)。

    依赖(一次性手工安装,见 backend/README.md):
      pip install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu121
      git clone --recursive https://github.com/FunAudioLLM/CosyVoice.git backend/cosyvoice
      参考 cosyvoice 仓库说明安装其依赖后,把本文件加入其 PYTHONPATH 使用。
    """

    name = "cosyvoice2"

    def __init__(self):
        import sys

        cv_root = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cosyvoice")
        for p in (cv_root, os.path.join(cv_root, "third_party", "Matcha-TTS")):
            if os.path.isdir(p) and p not in sys.path:
                sys.path.insert(0, p)
        from cosyvoice.cli.cosyvoice import CosyVoice2  # noqa: 惰性导入

        model_dir = os.path.join(CONFIG.models_dir, "CosyVoice2-0.5B")
        if not os.path.isdir(model_dir):
            raise RuntimeError(
                "未找到 CosyVoice2-0.5B 模型:请用 modelscope 下载到 backend/models/CosyVoice2-0.5B"
            )
        self.model = CosyVoice2(model_dir, load_jit=False, load_trt=False, fp16=True)
        self.sample_rate = int(getattr(self.model, "sample_rate", 24000) or 24000)
        self._interrupt = threading.Event()
        ref = CONFIG.get("tts", {}).get("ref_audio", "")
        if not ref or not os.path.exists(ref):
            raise RuntimeError("cosyvoice2 需要 5-10s 参考音频 tts.ref_audio(零样本克隆)")
        import torchaudio

        wav, sr = torchaudio.load(ref)
        # 参考音频文本(文件同名 .txt,无则用占位 —— 克隆效果受影响)
        prompt_text = ""
        txt_file = os.path.splitext(ref)[0] + ".txt"
        if os.path.exists(txt_file):
            prompt_text = open(txt_file, "r", encoding="utf-8").read().strip()
        self._prompt = (prompt_text, wav)
        self.speed = float(CONFIG.get("tts", {}).get("speed", 1.0))

    def synth_stream(self, text: str):
        import torchaudio
        import torch

        self._interrupt.clear()
        self.out_sample_rate = out_sr(self.sample_rate)
        prompt_text, prompt_wav = self._prompt
        for chunk in self.model.inference_zero_shot(
            text, prompt_text, prompt_wav, stream=True, speed=self.speed
        ):
            if self._interrupt.is_set():
                break
            wav = chunk["tts_speech"].numpy().flatten()  # 原生 24k float
            yield resample_to_bytes(wav, self.sample_rate, self.out_sample_rate)

    def stop(self):
        """置位中断标志:生成器下一次回到循环顶部即退出(不打断当前块的底层推理)。"""
        try:
            self._interrupt.set()
        except Exception:  # noqa: BLE001
            pass


_engine = None
_engine_lock = threading.Lock()


def create_tts():
    """按配置创建(单例);rvc/cosyvoice2 失败自动降级 sherpa。

    engine = auto | sherpa | cosyvoice2 | rvc
    另有 tts.rvc.enabled = true 时,即使 engine=auto 也优先启用 RVC 变声
    (基座仍是 sherpa VITS,只是输出前多一道 RVC 变声)。
    """
    global _engine
    with _engine_lock:
        if _engine:
            return _engine
        tts_cfg = CONFIG.get("tts", {}) or {}
        want = tts_cfg.get("engine", "auto")
        rcfg = tts_cfg.get("rvc", {}) or {}
        if want == "rvc" or rcfg.get("enabled"):
            try:
                from .rvc import RvcTtsEngine

                _engine = RvcTtsEngine()
                print(f"[tts] 引擎: {_engine.name}")
                return _engine
            except Exception as e:  # noqa: BLE001
                print(f"[tts] RVC 初始化失败, 降级为基座音色: {e}")
        if want in ("cosyvoice2", "auto"):
            try:
                _engine = CosyVoice2Engine()
                print(f"[tts] 引擎: {_engine.name}")
                return _engine
            except Exception as e:  # noqa: BLE001
                if want == "cosyvoice2":
                    print(f"[tts] cosyvoice2 初始化失败: {e}")
                print("[tts] 降级到 sherpa-vits")
        _engine = SherpaTtsEngine()
        print(f"[tts] 引擎: {_engine.name}")
        return _engine
