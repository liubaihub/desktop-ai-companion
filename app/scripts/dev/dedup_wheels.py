# -*- coding: utf-8 -*-
"""同名多版本 wheel 去重:同一包只保留版本最高的一个。

场景:fetch_all 的依赖解析器按约束选"最新兼容版",而 fetch_pin 又显式固定某版本,
两边可能各自下到不同版本(如 hydra_core 1.3.2 与 1.3.7),pip 装同名双版本报
ResolutionImpossible。本脚本在离线安装前统一收敛为单版本。

torch 特判:"2.3.1+cu121" 的版本键高于 "2.3.1"(CVDA 后缀解析成 121),故自然优先
CUDA 版;CPU 版 torch 仍建议在 rvc_install.ps1 里先按 cu121 显式剔除后再调本脚本。
用法: python scripts/dev/dedup_wheels.py [wheels_dir]
"""
import glob
import os
import re
import sys

W = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    "backend", ".rvc-wheels")


def _pkg(fn):
    m = re.match(r"^([a-zA-Z0-9_.]+?)-\d", fn)
    return m.group(1).lower().replace("_", "-") if m else fn


def _ver(fn):
    m = re.match(r"^[a-zA-Z0-9_.]+?-(\d[^-]*)", fn)
    s = m.group(1) if m else ""
    # 抽版本字符串里所有数字块:"2.3.1+cu121" -> (2,3,1,121), "+cpu" 无数字 -> 0
    nums = [int(x) for x in re.findall(r"\d+", s)]
    while len(nums) < 4:
        nums.append(0)
    return tuple(nums[:4])


def main():
    wheels = glob.glob(os.path.join(W, "*.whl"))
    best = {}
    for f in wheels:
        fn = os.path.basename(f)
        pkg = _pkg(fn)
        if pkg not in best or _ver(fn) > _ver(best[pkg]):
            best[pkg] = fn
    dropped = 0
    for f in wheels:
        fn = os.path.basename(f)
        keep = best[_pkg(fn)]
        if fn != keep:
            os.remove(f)
            dropped += 1
            print(f"  dedup drop {fn}  (keep {keep})")
    print(f"DEDUP_DONE dropped={dropped} kept={len(best)}")


if __name__ == "__main__":
    main()