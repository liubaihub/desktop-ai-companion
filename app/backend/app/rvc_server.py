# -*- coding: utf-8 -*-
"""RVC 变声 HTTP 服务(独立 launcher,带鉴权)。

为什么单独一个文件而不是继续 `python -m rvc_python api`:
    第三方包 rvc_python 自带的 API 服务**没有任何 token/请求头校验**,监听 5050 时
    本机任意进程/网页(DNS-rebinding)都能投喂音频做变声、甚至走 /upload_model 解压
    任意 zip(存在路径穿越面)。为不动第三方源码(升级可重构),这里复用它的
    create_app() 再套一层鉴权中间件,由本项目的 rvc.py 用 .rvc-venv 的 py3.11 直接运行。

鉴权策略(与 8797 同款思路,共用一份令牌):
    · 请求头 X-RVC-Token 必须与进程环境变量 RVC_AUTH_TOKEN 一致(hmac 常量时间比较);
    · 环境变量为空 = 不校验(开发态直连调试);
    · 令牌由 Electron 注入 LOCAL_PIPELINE_TOKEN,再经 rvc.py 透传到这里的 RVC_AUTH_TOKEN,
      三者同源,无 token 的外部进程一律 401。

参数集与 `python -m rvc_python api` 一致(仅 api 子命令 + 公共参数子集),由 rvc.py 原样传入。
"""
import argparse
import hmac
import os

import uvicorn
from fastapi.responses import JSONResponse
from rvc_python.api import create_app
from rvc_python.infer import RVCInference

RVC_AUTH_TOKEN = os.environ.get("RVC_AUTH_TOKEN", "").strip()
AUTH_HEADER = "x-rvc-token"


def _token_ok(request) -> bool:
    if not RVC_AUTH_TOKEN:
        return True
    got = request.headers.get(AUTH_HEADER, "")
    return hmac.compare_digest(got.encode("utf-8"), RVC_AUTH_TOKEN.encode("utf-8"))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="RVC inference API (auth-wrapped)")
    p.add_argument("-p", "--port", type=int, default=5050)
    p.add_argument("-l", "--listen", action="store_true", help="监听 0.0.0.0(默认为 127.0.0.1)")
    p.add_argument("-pm", "--preload-model", type=str, help="启动即预加载的模型名(可选)")
    # 与 rvc_python 公共参数对齐(rvc.py 按需传入)
    p.add_argument("-md", "--models_dir", type=str, default="rvc_models")
    p.add_argument("-ip", "--index", type=str, default="")
    p.add_argument("-de", "--device", type=str, default="cpu:0")
    p.add_argument("-me", "--method", type=str, default="rmvpe",
                   choices=["harvest", "crepe", "rmvpe", "pm"])
    p.add_argument("-v", "--version", type=str, default="v2", choices=["v1", "v2"])
    p.add_argument("-ir", "--index_rate", type=float, default=0.6)
    p.add_argument("-fr", "--filter_radius", type=int, default=3)
    p.add_argument("-rsr", "--resample_sr", type=int, default=0)
    p.add_argument("-rmr", "--rms_mix_rate", type=float, default=0.25)
    p.add_argument("-pr", "--protect", type=float, default=0.5)
    p.add_argument("-pi", "--pitch", default=0, type=int)
    return p


def main() -> None:
    args = build_parser().parse_args()

    rvc = RVCInference(models_dir=args.models_dir, device=args.device)
    rvc.set_params(
        f0method=args.method,
        f0up_key=args.pitch,
        index_rate=args.index_rate,
        filter_radius=args.filter_radius,
        resample_sr=args.resample_sr,
        rms_mix_rate=args.rms_mix_rate,
        protect=args.protect,
    )

    app = create_app()
    app.state.rvc = rvc

    @app.middleware("http")
    async def auth_middleware(request, call_next):
        if not _token_ok(request):
            return JSONResponse(status_code=401, content={"detail": "unauthorized"})
        return await call_next(request)

    if args.preload_model:
        rvc.load_model(args.preload_model)

    host = "0.0.0.0" if args.listen else "127.0.0.1"
    auth_on = "on" if RVC_AUTH_TOKEN else "off"
    print(f"[rvc-server] 启动变声服务 {host}:{args.port} (auth={auth_on})")
    uvicorn.run(app, host=host, port=args.port)


if __name__ == "__main__":
    main()