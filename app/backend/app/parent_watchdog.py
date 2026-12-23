# -*- coding: utf-8 -*-
"""parent_watchdog —— 宿主 Electron 异常退出时,Python 后端自行了断的底层保险。

为什么需要:正常退出时 Electron 会在 before-quit 用 `taskkill /T /F` 收掉整棵后端
进程树。但如果 Electron 被强杀(任务管理器结束)、崩溃或注销,before-quit 不执行,
Python 主服务与其拉起的 RVC 子进程(占约 2GB 显存)就会成为孤儿继续跑。

做法:spawn 后端时通过环境变量 COMPANION_PARENT_PID 传入 Electron 主进程 PID。
后端启动一个守护线程,周期性 OpenProcess 探测父进程;一旦它消失(任何死因),
就杀掉自己整棵进程树(含 RVC 孙子进程),绝不留孤儿。

杀树为什么不用 `taskkill /PID 自己 /T`(实测踩坑):
看门狗线程跑在后端主服务进程里,taskkill.exe 会成为它的子进程;在"从进程树内部
杀自己整棵树"时,杀到根进程的瞬间 taskkill 自己也被连带终止,双层 venv 启动器 +
CUDA 的 RVC 孙进程来不及被枚举/终止,结果 server 死了、RVC(占 ~2GB 显存)变孤儿。
因此这里改用 Toolhelp 快照自行枚举全部后代,逐个 TerminateProcess(叶子优先),
最后才终结自己 —— 点对点终止,不依赖 /T 的树枚举,也不存在执行体被提前带走的竞态。

只用标准库 + Windows API,无第三方依赖。非 Windows / 未传 PID 时为 no-op。
"""
import ctypes
import os
import threading
import time
from ctypes import wintypes

_PARENT_PID_ENV = "COMPANION_PARENT_PID"

# OpenProcess 访问位与错误常量
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_PROCESS_TERMINATE = 0x0001
_ERROR_ACCESS_DENIED = 5
_STILL_ACTIVE = 259
_TH32CS_SNAPPROCESS = 0x00000002
_INVALID_HANDLE = wintypes.HANDLE(-1).value

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
# 显式声明原型,64 位下避免 HANDLE/指针被当成 c_int 截断
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.GetExitCodeProcess.restype = wintypes.BOOL
kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
kernel32.Process32FirstW.restype = wintypes.BOOL
kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
kernel32.Process32NextW.restype = wintypes.BOOL
kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
kernel32.TerminateProcess.restype = wintypes.BOOL
kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
kernel32.GetCurrentProcess.restype = wintypes.HANDLE
kernel32.GetCurrentProcess.argtypes = []


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        # ULONG_PTR,64 位上 8 字节;用指针类型占位以保证布局正确
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", ctypes.c_wchar * 260),
    ]


def _process_exists(pid: int) -> bool:
    """进程是否存活。OpenProcess 失败 + 错误码判定:ACCESS_DENIED 视为存活。"""
    handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        # 句柄开不出:刚退出的 pid 通常是 INVALID_PARAMETER;权限不足是 ACCESS_DENIED
        # (5) —— 后者说明进程在,只是没权限,不能误判为死。
        return ctypes.get_last_error() == _ERROR_ACCESS_DENIED
    try:
        code = wintypes.DWORD()
        if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return code.value == _STILL_ACTIVE
        return True
    finally:
        kernel32.CloseHandle(handle)


def _collect_descendants(root_pid: int):
    """用 Toolhelp 快照枚举 root_pid 的全部后代 PID(不含 root)。

    返回列表按 BFS(父在前、子在后)排列;调用方反转即可叶子优先终止。
    快照失败时返回空列表。
    """
    snap = kernel32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not snap or snap == _INVALID_HANDLE:
        return []
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
        children = {}
        ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            children.setdefault(int(entry.th32ParentProcessID), []).append(
                int(entry.th32ProcessID)
            )
            ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snap)

    descendants = []
    stack = [int(root_pid)]
    seen = {int(root_pid)}
    while stack:
        cur = stack.pop()
        for child in children.get(cur, []):
            if child in seen:
                continue
            seen.add(child)
            descendants.append(child)
            stack.append(child)
    return descendants


def _terminate_pid(pid: int) -> bool:
    """点对点终止单个进程(不依赖任务树)。"""
    handle = kernel32.OpenProcess(_PROCESS_TERMINATE, False, int(pid))
    if not handle:
        return False
    try:
        return bool(kernel32.TerminateProcess(handle, 1))
    finally:
        kernel32.CloseHandle(handle)


def _kill_tree():
    """杀掉自身整棵进程树(含由本服务拉起的双层 venv + CUDA RVC 孙进程)。

    叶子优先:先终止占显存的 RVC 真进程,再终止其启动器,最后终结自己。
    TerminateProcess 为内核级异步终结,先杀完所有后代再对自己下手,执行线程
    在此之前不会被回收。

    注:这是"看门狗线程来得及轮询到父死亡"时的次保险。真机发现 Electron 被强杀时
    后端可能在毫秒级被连带结束、线程跑不到这里,因此 RVC 的主保险是 win_job 的
    Job Object(KILL_ON_JOB_CLOSE),内核保证不依赖本线程时序。
    """
    me = os.getpid()
    descendants = _collect_descendants(me)

    def _sweep():
        # reversed:BFS 是父在前,反转后孙辈(叶子)先被终止
        for pid in reversed(descendants):
            try:
                _terminate_pid(pid)
            except Exception:  # noqa: BLE001
                pass

    try:
        _sweep()
        # 给内核一点回收时间,再补刀仍存活者(双层启动器有时会晚一拍退出)
        time.sleep(0.8)
        for pid in descendants:
            try:
                if _process_exists(pid):
                    _terminate_pid(pid)
            except Exception:  # noqa: BLE001
                pass
    finally:
        # 终结自身(venv 启动器父进程会因子进程退出而自然结束)
        handle = kernel32.GetCurrentProcess()
        kernel32.TerminateProcess(handle, 1)
        os._exit(1)


def start_parent_watchdog(poll_sec: float = 0.5) -> bool:
    """启动父进程监控线程。返回是否实际启用。

    父 PID 来源(优先级):环境变量 COMPANION_PARENT_PID。
    父进程是自己 / 缺失 / 非 Windows 时不启用。
    """
    if os.name != "nt":
        return False
    raw = os.environ.get(_PARENT_PID_ENV, "").strip()
    if not raw.isdigit():
        return False
    parent_pid = int(raw)
    if parent_pid <= 0 or parent_pid == os.getpid():
        return False

    def _watch():
        # 给宿主一点启动缓冲,避免启动竞态误判
        deadline = time.time() + 5.0
        while time.time() < deadline:
            if not _process_exists(parent_pid):
                # 启动早期宿主就不在了:仍要退出,但先短暂确认,防 OpenProcess 抖动
                time.sleep(1.0)
                if not _process_exists(parent_pid):
                    _kill_tree()
                    return
            time.sleep(poll_sec)
        missed = 0
        while True:
            time.sleep(poll_sec)
            if _process_exists(parent_pid):
                missed = 0
                continue
            # 连续 3 次(~1.5s)探活失败才动手,避免偶发 OpenProcess 抖动误杀
            missed += 1
            if missed >= 3:
                _kill_tree()
                return

    t = threading.Thread(target=_watch, name="parent-watchdog", daemon=True)
    t.start()
    return True
