# -*- coding: utf-8 -*-
"""win_job —— 用 Windows Job Object 把子进程和当前进程绑成"同生共死"。

要解决的问题(真机踩坑):
Electron 是 Python 后端的宿主。正常退出时 Electron 用 `taskkill /T /F` 收整棵后端树;
但 Electron 被任务管理器结束/崩溃/注销时不走清理,后端会被系统在毫秒级连带结束,
此时后端里任何"看门狗线程 + 轮询"都来不及执行(线程还没跑到下一次探活,进程已没了),
结果由后端拉起的 RVC 变声服务(双层 venv 启动器 + 一个占约 2GB 显存的 CUDA 进程)
成了孤儿继续跑。

Job Object 是内核机制,从根上消除这个时序竞态:
  · 创建一个带 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 的作业;
  · 把 RVC 进程在 CREATE_SUSPENDED(挂起)状态创建,AssignProcessToJobObject 后再恢复;
  · 作业句柄由后端进程持有。只要后端进程消失(正常退出、被强杀、崩溃都一样),
    句柄随之关闭,内核保证把作业内整棵进程树(RVC 启动器及其 CUDA 子进程)全部终结。

不依赖任何 Python 线程;只在 Windows 上启用,非 Windows 下相关函数为安全 no-op。
仅使用标准库 ctypes。
"""
import ctypes
import sys
from ctypes import wintypes

# ---- 常量
_CREATE_SUSPENDED = 0x00000004
_CREATE_NO_WINDOW = 0x08000000
_THREAD_SUSPEND_RESUME = 0x0002
_TH32CS_SNAPTHREAD = 0x00000004
_INVALID_HANDLE = wintypes.HANDLE(-1).value

_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x0000000000002000

_PROCESS_SET_QUOTA = 0x0100
_PROCESS_TERMINATE = 0x0001
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
# AssignProcessToJobObject 需要的组合权限
_PROCESS_FOR_JOB = (_PROCESS_SET_QUOTA | _PROCESS_TERMINATE
                    | _PROCESS_QUERY_LIMITED_INFORMATION)

_STARTF_USESHOWWINDOW = 0x00000001
_SW_HIDE = 0


def _kernel():
    if not sys.platform.startswith("win"):
        return None
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = wintypes.HANDLE
    k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    k.SetInformationJobObject.restype = wintypes.BOOL
    k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                          ctypes.c_void_p, wintypes.DWORD]
    k.AssignProcessToJobObject.restype = wintypes.BOOL
    k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k.OpenProcess.restype = wintypes.HANDLE
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.OpenThread.restype = wintypes.HANDLE
    k.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.ResumeThread.restype = wintypes.DWORD
    k.ResumeThread.argtypes = [wintypes.HANDLE]
    k.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k.Thread32First.restype = wintypes.BOOL
    k.Thread32First.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
    k.Thread32Next.restype = wintypes.BOOL
    k.Thread32Next.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
    k.CloseHandle.restype = wintypes.BOOL
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    return k


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in
                ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                 "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class _BASIC_LIMIT(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong),
        ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_void_p),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class _EXTENDED_LIMIT(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _BASIC_LIMIT),
        ("IoInfo", _IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class _THREADENTRY32(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ThreadID", wintypes.DWORD),
        ("th32OwnerProcessID", wintypes.DWORD),
        ("tpBasePri", ctypes.c_long),
        ("tpDeltaPri", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
    ]


def create_kill_on_close_job(name: str = ""):
    """创建一个"句柄关闭即杀全组"的作业,返回作业句柄(HANDLE int);失败返回 None。

    调用方必须在自己存活期间一直持有该句柄(存在实例/模块变量上,别让它被 GC)。
    一旦持有进程死亡,OS 回收句柄,作业内进程被内核连带终结。
    """
    k = _kernel()
    if k is None:
        return None
    job = k.CreateJobObjectW(None, name or None)
    if not job:
        return None
    info = _EXTENDED_LIMIT()
    info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not k.SetInformationJobObject(job, _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                                     ctypes.byref(info), ctypes.sizeof(info)):
        k.CloseHandle(job)
        return None
    return job


def _first_thread_id(k, pid: int):
    snap = k.CreateToolhelp32Snapshot(_TH32CS_SNAPTHREAD, 0)
    if not snap or snap == _INVALID_HANDLE:
        return None
    try:
        e = _THREADENTRY32()
        e.dwSize = ctypes.sizeof(_THREADENTRY32)
        ok = k.Thread32First(snap, ctypes.byref(e))
        while ok:
            if int(e.th32OwnerProcessID) == int(pid):
                return int(e.th32ThreadID)
            ok = k.Thread32Next(snap, ctypes.byref(e))
    finally:
        k.CloseHandle(snap)
    return None


def resume_suspended_process(pid: int) -> bool:
    """恢复以 CREATE_SUSPENDED 创建的进程的主线程。挂起态只有一个线程。"""
    k = _kernel()
    if k is None:
        return False
    tid = _first_thread_id(k, pid)
    if tid is None:
        return False
    th = k.OpenThread(_THREAD_SUSPEND_RESUME, False, tid)
    if not th:
        return False
    try:
        k.ResumeThread(th)
        return True
    finally:
        k.CloseHandle(th)


def assign_process_to_job(job, pid: int) -> bool:
    """把已(挂起)创建的进程加入作业。只负责入组,不恢复线程。

    子进程以 CREATE_SUSPENDED 创建:此时只有一个主线程且尚未执行,先加入作业
    (它今后 CreateProcess 派生的子进程会默认进同一作业,除非显式 breakaway),
    再由调用方 resume_suspended_process 恢复,无竞态。
    """
    k = _kernel()
    if k is None or not job:
        return False
    proc = k.OpenProcess(_PROCESS_FOR_JOB, False, int(pid))
    if not proc:
        return False
    try:
        return bool(k.AssignProcessToJobObject(job, proc))
    finally:
        k.CloseHandle(proc)


def close_job_handle(job) -> None:
    """关闭作业句柄。

    带 KILL_ON_JOB_CLOSE 的作业在最后一个句柄关闭时,内核会连带终结组内所有进程。
    优雅退出时主动调用,可作为 RVC 清理的最终兜底(直接 terminate 没带走的
    CUDA 孙进程也会被一并终结)。
    """
    k = _kernel()
    if k is None or not job:
        return
    try:
        k.CloseHandle(job)
    except Exception:  # noqa: BLE001
        pass
