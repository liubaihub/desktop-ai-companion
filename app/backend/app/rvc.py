# -*- coding: utf-8 -*-
"""RVC 变声接入:让助手的回复用目标音色(如御姐音)说话。

RVC 是**声音→声音**的变声器,不是 TTS。完整链路:

    文本 --(基座 TTS: sherpa VITS)--> 原声 wav --(RVC 变声)--> 御姐音 wav

为什么走独立进程 + HTTP,而不是直接 import:
  · 后端跑在 py3.10 的 backend/.venv,而 RVC 需要 py3.11(fairseq/torch 轮子是 cp311);
  · 两套 torch/fairseq 依赖互不干扰,崩了也只是变声降级,不会带崩主服务。
  · rvc-python 自带 FastAPI 服务:`python -m rvc_python api`,见 RvcServer。

两个已踩的坑(本文件已处理):
  1. faiss 的 C++ 层用**窄字符 fopen**,工作区路径含中文时读 .index 会报
     "could not open ... Illegal byte sequence" —— 故把模型目录镜像到纯 ASCII 缓存
     目录再交给 RVC(ascii_models_dir);
  2. rvc-python 的 resample_sr 会把音频重采样到该采样率,却仍按模型原生 tgt_sr
     写文件头,默认 48000 会让成品**慢 1.2 倍** —— 故强制 resample_sr=0。

代价:RVC 需要**整句**音频,无法像 VITS 那样边合成边出声。每句延迟 = 基座合成 +
变声推理(CPU 数秒 / GPU 亚秒级)。故 GPU 是实际可用的前提,CPU 仅用于验证。
"""
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import wave

from .config import CONFIG

RVC_API_DEFAULT = "http://127.0.0.1:5050"


# ---------------------------------------------------------------- 工具
def ascii_models_dir(src: str) -> str:
    """faiss 只吃纯 ASCII 路径。src 非 ASCII 时把其**模型子目录**镜像到缓存目录。

    返回可直接交给 RVC 的 models_dir。找不到可写 ASCII 目录时原样返回
    (RVC 会以无 index 模式继续跑,只是音色相似度略降,不会报错退出)。
    """
    try:
        src.encode("ascii")
        return src
    except UnicodeEncodeError:
        pass
    cache = _ascii_cache()
    if not cache:
        print("[rvc] 警告: 无可用 ASCII 目录, 将以无 index 模式运行")
        return src
    for name in os.listdir(src):
        s_dir = os.path.join(src, name)
        if not os.path.isdir(s_dir):
            continue
        d_dir = os.path.join(cache, name)
        os.makedirs(d_dir, exist_ok=True)
        for f in os.listdir(s_dir):
            sf, df = os.path.join(s_dir, f), os.path.join(d_dir, f)
            if os.path.isfile(sf) and (
                not os.path.exists(df) or os.path.getsize(df) != os.path.getsize(sf)
            ):
                shutil.copy2(sf, df)
    return cache


def _ascii_cache():
    for base in (os.environ.get("LOCALAPPDATA"), tempfile.gettempdir(),
                 os.environ.get("TEMP"), os.environ.get("TMP")):
        if not base:
            continue
        try:
            base.encode("ascii")
        except UnicodeEncodeError:
            continue
        path = os.path.join(base, "3d-companion-rvc-models")
        try:
            os.makedirs(path, exist_ok=True)
            return path
        except OSError:
            continue
    return None


def pcm_to_wav(pcm_s16le: bytes, sr: int, channels: int = 1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(pcm_s16le)
    return buf.getvalue()


def wav_to_pcm(wav_bytes: bytes):
    """wav -> (float32 [-1,1] 单声道, 采样率)。RVC 产物是 16bit PCM。"""
    import numpy as np

    with wave.open(io.BytesIO(wav_bytes)) as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        sw = w.getsampwidth()
        raw = w.readframes(w.getnframes())
    if sw == 2:
        a = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sw == 4:
        a = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        a = np.frombuffer(raw, dtype=np.uint8).astype(np.float32) / 128.0 - 1.0
    if ch > 1:
        a = a.reshape(-1, ch).mean(axis=1)
    return a, sr


def find_rvc_python(root: str) -> str:
    """定位 RVC 专用解释器(py3.11 venv),支持环境变量覆盖。

    root 传 backend 目录(即 app/ 的上一级)。
    """
    env = os.environ.get("DSH_RVC_PYTHON")
    if env and os.path.exists(env):
        return env
    for rel in (os.path.join(".rvc-venv", "Scripts", "python.exe"),
                os.path.join("backend", ".rvc-venv", "Scripts", "python.exe")):
        cand = os.path.join(root, rel)
        if os.path.exists(cand):
            return cand
    return ""


# ---------------------------------------------------------------- HTTP 客户端
class RvcClient:
    def __init__(self, base_url: str = RVC_API_DEFAULT, timeout: float = 300.0,
                 token: str = ""):
        self.base_url = (base_url or RVC_API_DEFAULT).rstrip("/")
        self.timeout = timeout
        self.token = (token or "").strip()

    def _req(self, path, data=None, method=None):
        url = self.base_url + path
        body = json.dumps(data).encode("utf-8") if data is not None else None
        req = urllib.request.Request(url, data=body, method=method or ("POST" if body else "GET"))
        if body:
            req.add_header("Content-Type", "application/json")
        # 鉴权令牌请求头:与 rvc_server.py 的 RVC_AUTH_TOKEN 对齐(token 空则不带)
        if self.token:
            req.add_header("X-RVC-Token", self.token)
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return r.read()

    def health(self) -> bool:
        try:
            self._req("/models")
            return True
        except Exception:  # noqa: BLE001
            return False

    def wait_ready(self, timeout: float = 240.0) -> bool:
        t0 = time.time()
        while time.time() - t0 < timeout:
            if self.health():
                return True
            time.sleep(1.0)
        return False

    def models(self):
        return json.loads(self._req("/models")).get("models", [])

    def load_model(self, name: str):
        self._req(f"/models/{name}", method="POST")

    def set_params(self, **kw):
        self._req("/params", {"params": kw})

    def convert(self, wav_bytes: bytes) -> bytes:
        """整段 wav 进去, 目标音色 wav 出来。"""
        b64 = base64.b64encode(wav_bytes).decode("ascii")
        return self._req("/convert", {"audio_data": b64})


# ---------------------------------------------------------------- 服务进程
class RvcServer:
    """用 RVC 专用解释器(backend/.rvc-venv 的 py3.11)拉起鉴权版变声服务。

    · 入口换成 app.rvc_server(本项目文件):复用 rvc_python 的 FastAPI app 再套 token 中间件;
    · 令牌经环境变量 RVC_AUTH_TOKEN 注入,与 Electron 下发的 LOCAL_PIPELINE_TOKEN 同源;
      为空时 rvc_server 不校验(开发态直连调试)。
    日志写文件而非管道:沙箱/受限环境下管道 stdio 可能被拒,且文件便于事后排查。
    """

    def __init__(self, python: str, port: int, models_dir: str, model: str,
                 device: str = "cpu:0", log_path: str = "", token: str = ""):
        self.python = python
        self.port = int(port)
        self.models_dir = models_dir
        self.model = model
        self.device = device
        self.token = (token or "").strip()
        self.log_path = log_path or os.path.join(tempfile.gettempdir(), "rvc-api.log")
        self.proc = None

    def start(self):
        cmd = [
            self.python, "-m", "app.rvc_server",
            "-p", str(self.port),
            "-md", self.models_dir,
            "-de", self.device,
            "-me", "rmvpe",
            "-rsr", "0",          # 关键:禁止重采样(否则成品变速)
            "-ir", "0.5",
            "-pr", "0.33",
        ]
        if self.model:
            cmd += ["-pm", self.model]
        env = dict(os.environ)
        if self.token:
            env["RVC_AUTH_TOKEN"] = self.token
        else:
            env.pop("RVC_AUTH_TOKEN", None)
        # `-m app.rvc_server` 需 import `app` 包:把 backend 根加入 PYTHONPATH(与 cwd 一致)
        backend_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        env["PYTHONPATH"] = backend_root + os.pathsep + env.get("PYTHONPATH", "")
        print(f"[rvc] 启动变声服务(auth={'on' if self.token else 'off'}): {' '.join(cmd)}")
        self._log = open(self.log_path, "w", encoding="utf-8", errors="replace")
        flags = 0
        if hasattr(subprocess, "CREATE_NO_WINDOW"):
            flags = subprocess.CREATE_NO_WINDOW

        # 用 Windows Job Object 把 RVC 与本服务绑成同生共死:本服务一旦异常死亡
        # (Electron 被任务管理器结束/崩溃,后端被毫秒级连带),内核会在句柄关闭时
        # 自动杀掉作业里整棵 RVC 树(含双层 venv 启动器和占 ~2GB 显存的 CUDA 进程),
        # 不依赖任何 Python 轮询,避免孤儿占显存。
        # 做法:挂起创建 -> 加入作业(今后它派生的子进程自动进同作业) -> 恢复。
        from . import win_job
        self._job = None
        suspended = False
        if sys.platform.startswith("win"):
            self._job = win_job.create_kill_on_close_job("companion-rvc-job")
            if self._job:
                flags |= 0x00000004  # CREATE_SUSPENDED
                suspended = True
            else:
                print("[rvc] Job Object 创建失败,退回普通启动(父看门狗仍兜底)")

        self.proc = subprocess.Popen(
            cmd, stdout=self._log, stderr=subprocess.STDOUT,
            cwd=os.path.dirname(self.python), creationflags=flags, env=env,
        )
        if suspended:
            # 入组可能因"本进程已在不允许嵌套的作业里"等原因失败:无论成功与否都必须
            # 恢复挂起的主线程;失败则丢弃作业、退化为普通启动(父看门狗仍兜底)。
            assigned = win_job.assign_process_to_job(self._job, self.proc.pid)
            if not win_job.resume_suspended_process(self.proc.pid):
                try:
                    self.proc.kill()
                except Exception:  # noqa: BLE001
                    pass
                raise RuntimeError("无法恢复挂起的 RVC 进程")
            if not assigned:
                print("[rvc] 进程加入 Job Object 失败(可能已在受限作业内),退化为普通启动")
                win_job.close_job_handle(self._job)
                self._job = None
        return self.proc

    def stop(self):
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=10)
            except Exception:  # noqa: BLE001
                try:
                    self.proc.kill()
                except Exception:  # noqa: BLE001
                    pass
        try:
            self._log.close()
        except Exception:  # noqa: BLE001
            pass
        # 关闭作业句柄:KILL_ON_JOB_CLOSE 会兜底终结作业内整棵 RVC 树(含 CUDA 孙进程),
        # 即使上面的 terminate 只带走了启动器。放在最后,确保句柄一定释放。
        job = getattr(self, "_job", None)
        if job:
            from . import win_job
            win_job.close_job_handle(job)
            self._job = None


# ---------------------------------------------------------------- TTS 引擎
class RvcTtsEngine:
    """基座 TTS + RVC 变声的包装引擎(接口与 SherpaTtsEngine 一致)。

    非流式:每句先把基座音频收全,再整句送去变声,然后分块吐给播放端。
    """

    name = "rvc"

    def __init__(self):
        from .tts import SherpaTtsEngine, out_sr  # 惰性导入,避免与 tts.py 循环

        tts_cfg = CONFIG.get("tts", {}) or {}
        rcfg = tts_cfg.get("rvc", {}) or {}

        self.base = SherpaTtsEngine()
        self.speed = getattr(self.base, "speed", 1.0)
        self.base_sr = int(self.base.sample_rate)

        api_url = rcfg.get("api_url") or RVC_API_DEFAULT
        # 鉴权令牌:与 8797 同源(LOCAL_PIPELINE_TOKEN 由 Electron 注入父后端进程,
        # 这里透传给 RVC 子服务与客户端)。空 = 不鉴权(开发态)。
        self.token = os.environ.get("LOCAL_PIPELINE_TOKEN", "").strip()
        self.client = RvcClient(api_url, token=self.token)
        self.model_name = rcfg.get("model") or "haoshengyin"
        self.server = None

        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        if not self.client.health() and rcfg.get("autostart", True):
            py = find_rvc_python(root)
            if not py:
                raise RuntimeError(
                    "RVC 服务未运行且找不到 RVC 解释器:请先跑 scripts/dev/setup-rvc.ps1"
                )
            models_src = rcfg.get("models_dir") or os.path.join(root, "models", "rvc")
            models_dir = ascii_models_dir(models_src)
            device = rcfg.get("device") or "cpu:0"
            self.server = RvcServer(py, self._port(api_url), models_dir,
                                    self.model_name, device, token=self.token)
            self.server.start()
            # 后端正常退出时顺手收掉子进程,免得留下孤儿服务占着 5050 端口
            import atexit

            atexit.register(self.server.stop)

        if not self.client.wait_ready(float(rcfg.get("startup_timeout", 240))):
            raise RuntimeError(f"RVC 服务未就绪: {api_url}(日志见 {getattr(self.server, 'log_path', '')})")

        self.client.set_params(
            f0method="rmvpe",
            f0up_key=int(rcfg.get("f0up_key", 0) or 0),
            index_rate=float(rcfg.get("index_rate", 0.5)),
            protect=float(rcfg.get("protect", 0.33)),
            resample_sr=0,
            rms_mix_rate=float(rcfg.get("rms_mix_rate", 1.0)),
            filter_radius=int(rcfg.get("filter_radius", 3)),
        )
        try:
            self.client.load_model(self.model_name)
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(f"RVC 加载模型 {self.model_name} 失败: {e}")

        self.native_sr = int(self._probe_rate() or rcfg.get("output_sr") or 40000)
        self.sample_rate = self.native_sr
        self.out_sample_rate = out_sr(self.native_sr)
        self._stop = threading.Event()
        print(f"[tts] rvc 就绪(model={self.model_name}, 基座 {self.base_sr}Hz -> "
              f"变声 {self.native_sr}Hz, 输出 {self.out_sample_rate}Hz)")

    def apply_runtime_params(self, rcfg: dict):
        """运行期热更新可即时生效的变声参数(不必重启服务/重载模型)。

        可热改:f0up_key / index_rate / protect / rms_mix_rate / filter_radius。
        不在这里改:model 切换、enabled 开关、device(涉及加载模型/重启服务),由调用方提示重启。
        """
        if not isinstance(rcfg, dict):
            return
        try:
            params = {
                "f0method": "rmvpe",
                "resample_sr": 0,
                "f0up_key": int(rcfg.get("f0up_key", 0) or 0),
                "index_rate": float(rcfg.get("index_rate", 0.5)),
                "protect": float(rcfg.get("protect", 0.33)),
                "rms_mix_rate": float(rcfg.get("rms_mix_rate", 1.0)),
                "filter_radius": int(rcfg.get("filter_radius", 3)),
            }
            self.client.set_params(**params)
        except Exception as e:  # noqa: BLE001
            print(f"[rvc] 热更新参数失败: {e}")

    @staticmethod
    def _port(api_url: str) -> int:
        try:
            return int(api_url.rsplit(":", 1)[1].strip("/"))
        except Exception:  # noqa: BLE001
            return 5050

    def _probe_rate(self):
        """探测模型原生输出采样率(v1=48k / v2=40k):拿一小段正弦试转一次。"""
        try:
            import numpy as np

            n = int(self.base_sr * 0.4)
            t = np.linspace(0, 0.4, n, endpoint=False)
            sig = (0.05 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
            pcm = (np.clip(sig, -1, 1) * 32767).astype(np.int16).tobytes()
            out = self.client.convert(pcm_to_wav(pcm, self.base_sr))
            _, sr = wav_to_pcm(out)
            return sr
        except Exception as e:  # noqa: BLE001
            print(f"[rvc] 采样率探测失败({e}), 回退配置值")
            return None

    def synth_stream(self, text: str):
        """整句合成 -> 变声 -> 分块吐出 s16le mono PCM。"""
        from .tts import resample_to_bytes

        self._stop.clear()
        self.out_sample_rate = self.out_sample_rate or self.native_sr
        pcm = b"".join(c for c in self.base.synth_stream(text) if c)
        if not pcm or self._stop.is_set():
            return
        try:
            out = self.client.convert(pcm_to_wav(pcm, self.base_sr))
        except Exception as e:  # noqa: BLE001
            print(f"[rvc] 变声失败, 本句回退基座音色: {e}")
            yield pcm if self.base_sr == self.out_sample_rate else self._resample(pcm)
            return
        if self._stop.is_set():
            return
        samples, sr = wav_to_pcm(out)
        data = resample_to_bytes(samples, sr, self.out_sample_rate)
        # 分块吐(每块 ~0.1s),让播放端尽早出声,也让打断更及时
        step = max(2, int(self.out_sample_rate * 0.1) * 2)
        for i in range(0, len(data), step):
            if self._stop.is_set():
                return
            yield data[i:i + step]

    def _resample(self, pcm: bytes) -> bytes:
        from .tts import resample_to_bytes
        import numpy as np

        a = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        return resample_to_bytes(a, self.base_sr, self.out_sample_rate)

    def stop(self):
        self._stop.set()
        try:
            self.base.stop()
        except Exception:  # noqa: BLE001
            pass

    def close(self):
        self.stop()
        if self.server:
            self.server.stop()
            self.server = None