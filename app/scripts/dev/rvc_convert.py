# -*- coding: utf-8 -*-
"""RVC 变声: 把 test_input.wav 换成御姐音 haoshengyin。
运行: backend\\.rvc-venv\\Scripts\\python.exe scripts/dev/rvc_convert.py [--cpu]
产物: backend/models/rvc/test_output.wav

注意: faiss 的 C++ 层用窄字符 fopen, 工作区路径含中文时读 .index 会
"could not open ... Illegal byte sequence"。故先把模型子目录镜像到纯 ASCII
缓存目录, 再把该目录作为 models_dir 交给 RVC。
"""
import os
import shutil
import tempfile


def ascii_models_dir(src: str) -> str:
    """路径非 ASCII 时, 把 src 下的模型子目录镜像到 ASCII 缓存目录并返回它。"""
    try:
        src.encode("ascii")
        return src
    except UnicodeEncodeError:
        pass
    cache = _ascii_cache()
    if not cache:
        print("警告: 找不到可写的 ASCII 目录, 将以无 index 模式运行(音色相似度略降)")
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
                print(f"staged {f}")
    print(f"ASCII 模型缓存: {cache}")
    return cache


def _ascii_cache():
    """按优先级挑一个可写的纯 ASCII 目录(faiss 窄字符 fopen 的要求)。"""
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


def main():
    import sys

    from rvc_python.infer import RVCInference

    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    MODELS_DIR = os.path.join(root, "backend", "models", "rvc")
    INPUT = os.path.join(MODELS_DIR, "test_input.wav")
    OUTPUT = os.path.join(MODELS_DIR, "test_output.wav")

    device = "cpu" if "--cpu" in sys.argv else "cuda:0"
    models_dir = ascii_models_dir(MODELS_DIR)

    print(f"device={device}  models_dir={models_dir}")
    rvc = RVCInference(models_dir=models_dir, device=device)
    # resample_sr 必须为 0:rvc-python 的 vc_single 会把音频重采样到 resample_sr,
    # 却仍按模型 tgt_sr(40k) 写文件头 —— 默认 48000 会让成品慢 1.2 倍(拖沓)。
    rvc.set_params(f0method="rmvpe", f0up_key=0, index_rate=0.5, protect=0.33,
                   resample_sr=0, rms_mix_rate=1.0, filter_radius=3)
    rvc.load_model("haoshengyin")
    rvc.infer_file(INPUT, OUTPUT)
    print("DONE", OUTPUT)


if __name__ == "__main__":
    main()