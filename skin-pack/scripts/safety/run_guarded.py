"""Windows production guard: suspended spawn, verified CPU Job Object hard cap,
single Blender, fixed affinity, fresh temperature feed and time/memory limits.
No unguarded fallback. Output is JSONL plus a machine-readable final report.
"""
import argparse, ctypes as C, ctypes.wintypes as W, datetime, json, os
from pathlib import Path
import re, subprocess, sys, time

ROOT=Path(__file__).resolve().parents[2]
K=C.WinDLL('kernel32',use_last_error=True)
ULONG_PTR=C.c_size_t
class STARTUPINFO(C.Structure):
    _fields_=[('cb',W.DWORD),('reserved',W.LPWSTR),('desktop',W.LPWSTR),('title',W.LPWSTR),('x',W.DWORD),('y',W.DWORD),('xSize',W.DWORD),('ySize',W.DWORD),('xChars',W.DWORD),('yChars',W.DWORD),('fill',W.DWORD),('flags',W.DWORD),('show',W.WORD),('cbReserved',W.WORD),('reserved2',C.POINTER(C.c_byte)),('stdin',W.HANDLE),('stdout',W.HANDLE),('stderr',W.HANDLE)]
class PROCESSINFO(C.Structure):
    _fields_=[('process',W.HANDLE),('thread',W.HANDLE),('pid',W.DWORD),('tid',W.DWORD)]
class BASICLIMIT(C.Structure):
    _fields_=[('processTime',C.c_int64),('jobTime',C.c_int64),('flags',W.DWORD),('minWorkingSet',ULONG_PTR),('maxWorkingSet',ULONG_PTR),('activeProcessLimit',W.DWORD),('affinity',ULONG_PTR),('priorityClass',W.DWORD),('schedulingClass',W.DWORD)]
class IOCOUNTERS(C.Structure):
    _fields_=[(x,C.c_uint64) for x in ['readOps','writeOps','otherOps','readBytes','writeBytes','otherBytes']]
class EXTENDEDLIMIT(C.Structure):
    _fields_=[('basic',BASICLIMIT),('io',IOCOUNTERS),('processMemoryLimit',ULONG_PTR),('jobMemoryLimit',ULONG_PTR),('peakProcessMemory',ULONG_PTR),('peakJobMemory',ULONG_PTR)]
class CPURATE(C.Structure):_fields_=[('flags',W.DWORD),('rate',W.DWORD)]
class POWERTHROTTLING(C.Structure):_fields_=[('version',W.DWORD),('control',W.DWORD),('state',W.DWORD)]
class ACCOUNTING(C.Structure):
    _fields_=[('totalUser',C.c_int64),('totalKernel',C.c_int64),('periodUser',C.c_int64),('periodKernel',C.c_int64),('pageFaults',W.DWORD),('totalProcesses',W.DWORD),('activeProcesses',W.DWORD),('terminatedProcesses',W.DWORD)]
K.CreateJobObjectW.argtypes=[C.c_void_p,W.LPCWSTR];K.CreateJobObjectW.restype=W.HANDLE
K.SetInformationJobObject.argtypes=[W.HANDLE,C.c_int,C.c_void_p,W.DWORD];K.SetInformationJobObject.restype=W.BOOL
K.QueryInformationJobObject.argtypes=[W.HANDLE,C.c_int,C.c_void_p,W.DWORD,C.c_void_p];K.QueryInformationJobObject.restype=W.BOOL
K.AssignProcessToJobObject.argtypes=[W.HANDLE,W.HANDLE];K.AssignProcessToJobObject.restype=W.BOOL
K.CreateProcessW.argtypes=[W.LPCWSTR,W.LPWSTR,C.c_void_p,C.c_void_p,W.BOOL,W.DWORD,C.c_void_p,W.LPCWSTR,C.POINTER(STARTUPINFO),C.POINTER(PROCESSINFO)];K.CreateProcessW.restype=W.BOOL
K.ResumeThread.argtypes=[W.HANDLE];K.ResumeThread.restype=W.DWORD
K.WaitForSingleObject.argtypes=[W.HANDLE,W.DWORD];K.WaitForSingleObject.restype=W.DWORD
K.GetExitCodeProcess.argtypes=[W.HANDLE,C.POINTER(W.DWORD)];K.GetExitCodeProcess.restype=W.BOOL
K.TerminateProcess.argtypes=[W.HANDLE,W.UINT];K.TerminateProcess.restype=W.BOOL
K.TerminateJobObject.argtypes=[W.HANDLE,W.UINT];K.TerminateJobObject.restype=W.BOOL
K.GetProcessTimes.argtypes=[W.HANDLE,C.POINTER(W.FILETIME),C.POINTER(W.FILETIME),C.POINTER(W.FILETIME),C.POINTER(W.FILETIME)];K.GetProcessTimes.restype=W.BOOL
K.GetProcessAffinityMask.argtypes=[W.HANDLE,C.POINTER(ULONG_PTR),C.POINTER(ULONG_PTR)];K.GetProcessAffinityMask.restype=W.BOOL
K.CloseHandle.argtypes=[W.HANDLE];K.CloseHandle.restype=W.BOOL
K.GetCurrentProcess.restype=W.HANDLE
K.SetProcessInformation.argtypes=[W.HANDLE,C.c_int,C.c_void_p,W.DWORD];K.SetProcessInformation.restype=W.BOOL
K.GetProcessInformation.argtypes=[W.HANDLE,C.c_int,C.c_void_p,W.DWORD];K.GetProcessInformation.restype=W.BOOL
def check(ok,label):
    if not ok:raise OSError(C.get_last_error(),label+' failed; refusing unguarded execution')
def stamp():return datetime.datetime.now(datetime.timezone.utc).isoformat()
def tempfeed(path):
    data=json.loads(path.read_text(encoding='utf-8-sig'))
    raw=re.sub(r'(\.\d{6})\d+',r'\1',data['updatedAt'].replace('Z','+00:00'))
    ts=datetime.datetime.fromisoformat(raw)
    age=(datetime.datetime.now(datetime.timezone.utc)-ts).total_seconds()
    value=data.get('cpuTemperatureC')
    if age< -2 or age>10 or not isinstance(value,(int,float)) or not 5<value<115:raise ValueError('CPU temperature feed missing, stale or invalid')
    if not data.get('cpuSensor'):raise ValueError('CPU sensor identity absent')
    return {'cpuTemperatureC':value,'cpuSensor':data['cpuSensor'],'sensorAgeSeconds':round(age,2)}
def gpu():
    p=subprocess.run(['nvidia-smi','--query-gpu=name,temperature.gpu,memory.used,memory.total,utilization.gpu','--format=csv,noheader,nounits'],capture_output=True,text=True,timeout=5,creationflags=0x08000000)
    if p.returncode:raise RuntimeError('nvidia-smi failed')
    values=p.stdout.strip().splitlines()[0].split(', ')
    return dict(zip(['gpuName','gpuTemperatureC','gpuMemoryMiB','gpuTotalMiB','gpuUtilizationPercent'],[values[0]]+[float(v) for v in values[1:]]))
def cpu_seconds(job):
    acc=ACCOUNTING();check(K.QueryInformationJobObject(job,1,C.byref(acc),C.sizeof(acc),None),'Job CPU accounting')
    return (acc.totalUser+acc.totalKernel)/1e7
def no_blender():
    # Toolhelp avoids tasklist's credential/WMI failures and localized output.
    class PROCESSENTRY(C.Structure):
        _fields_=[('size',W.DWORD),('usage',W.DWORD),('pid',W.DWORD),
                  ('heap',ULONG_PTR),('module',W.DWORD),('threads',W.DWORD),
                  ('parent',W.DWORD),('priority',W.LONG),('flags',W.DWORD),
                  ('exe',W.WCHAR*260)]
    K.CreateToolhelp32Snapshot.argtypes=[W.DWORD,W.DWORD]
    K.CreateToolhelp32Snapshot.restype=W.HANDLE
    K.Process32FirstW.argtypes=[W.HANDLE,C.POINTER(PROCESSENTRY)]
    K.Process32NextW.argtypes=[W.HANDLE,C.POINTER(PROCESSENTRY)]
    snapshot=K.CreateToolhelp32Snapshot(2,0)
    check(snapshot != C.c_void_p(-1).value,'Process snapshot')
    try:
        entry=PROCESSENTRY();entry.size=C.sizeof(entry)
        check(K.Process32FirstW(snapshot,C.byref(entry)),'Process enumeration')
        while True:
            if entry.exe.lower()=='blender.exe':
                raise RuntimeError('Existing Blender detected; concurrent Blender execution refused')
            if not K.Process32NextW(snapshot,C.byref(entry)):
                if C.get_last_error()!=18:check(False,'Process enumeration continuation')
                break
    finally:K.CloseHandle(snapshot)

def main():
    ap=argparse.ArgumentParser();ap.add_argument('--name',required=True);ap.add_argument('--max-seconds',type=int,default=120);ap.add_argument('--cpu-percent',type=int,default=20);ap.add_argument('--eco-qos',action='store_true');ap.add_argument('--preflight',action='store_true');ap.add_argument('--sensor-feed',default='tools/diagnostics/2026-10-07/sensors.json');ap.add_argument('command',nargs=argparse.REMAINDER);a=ap.parse_args()
    cmd=a.command[1:] if a.command[:1]==['--'] else a.command
    if not cmd or not a.name.replace('-','').replace('_','').isalnum():raise ValueError('Valid run name and command required')
    if Path(cmd[0]).name.lower()=='blender.exe' and '--python-exit-code' not in cmd:
        cmd[1:1]=['--python-exit-code','1']
    if a.max_seconds<1 or a.max_seconds>120:raise ValueError('Maximum batch length is 120 seconds')
    if not 1<=a.cpu_percent<=20:raise ValueError('CPU cap must be 1..20 percent')
    if a.preflight:
        allowed=['cpu_probe.py','gpu_preflight.py','sensor_probe.ps1']
        if a.max_seconds>30 or not any(Path(x).name in allowed for x in cmd):raise ValueError('Sensor-free preflight permits only named short diagnostics <=30 seconds')
    out=ROOT/'tools/diagnostics/2026-10-07'/a.name
    out.mkdir(parents=True,exist_ok=False)
    feed=(ROOT/a.sensor_feed).resolve();events=[];job=None;pi=PROCESSINFO();reason=None;exitcode=None
    report={'startedAt':stamp(),'command':cmd,'cpuRateHardCapPercent':a.cpu_percent,'maxSeconds':a.max_seconds,'preflight':a.preflight,'status':'initializing'}
    def event(data):
        data={'at':stamp(),**data};events.append(data)
        with (out/'telemetry.jsonl').open('a',encoding='utf8') as f:f.write(json.dumps(data,ensure_ascii=False)+'\n')
    try:
        no_blender()
        initial=gpu()
        if initial['gpuTemperatureC']>=80:raise RuntimeError('GPU >=80 C; no launch')
        if not a.preflight:
            initial.update(tempfeed(feed))
            if initial['cpuTemperatureC']>=85:raise RuntimeError('CPU >=85 C; no launch')
        event({'type':'prelaunch',**initial})
        job=K.CreateJobObjectW(None,None);check(job,'CreateJobObject')
        rate=CPURATE(0x1|0x4,a.cpu_percent*100);check(K.SetInformationJobObject(job,15,C.byref(rate),C.sizeof(rate)),'CPU hard cap')
        verified=CPURATE();check(K.QueryInformationJobObject(job,15,C.byref(verified),C.sizeof(verified),None),'CPU cap readback')
        if verified.flags!=5 or verified.rate!=a.cpu_percent*100:raise RuntimeError('CPU hard cap readback mismatch')
        available=ULONG_PTR();system=ULONG_PTR();check(K.GetProcessAffinityMask(K.GetCurrentProcess(),C.byref(available),C.byref(system)),'Affinity enumeration')
        bits=[i for i in range(64) if available.value&(1<<i)];selected=bits[::2][:4];affinity=sum(1<<i for i in selected)
        limits=EXTENDEDLIMIT();limits.basic.flags=0x2000|0x10|0x200;limits.basic.affinity=affinity;limits.jobMemoryLimit=6*1024**3
        check(K.SetInformationJobObject(job,9,C.byref(limits),C.sizeof(limits)),'Kill-on-close, affinity and memory limits')
        readlimits=EXTENDEDLIMIT();check(K.QueryInformationJobObject(job,9,C.byref(readlimits),C.sizeof(readlimits),None),'Job limits readback')
        if readlimits.basic.affinity!=affinity:raise RuntimeError('Affinity readback mismatch')
        event({'type':'guard-configured','cpuRateFlags':verified.flags,'cpuRate':verified.rate,'affinityMask':hex(affinity),'logicalCpuIndices':selected,'memoryLimitBytes':limits.jobMemoryLimit})
        # Threaded numerical work cannot silently use all available cores.
        env=os.environ.copy()
        for key in ['OMP_NUM_THREADS','OPENBLAS_NUM_THREADS','MKL_NUM_THREADS','NUMEXPR_NUM_THREADS','BLIS_NUM_THREADS']:env[key]='4'
        envtext='\0'.join(k+'='+v for k,v in sorted(env.items(),key=lambda kv:kv[0].upper()))+'\0\0';envbuffer=C.create_unicode_buffer(envtext)
        import msvcrt
        with (out/'process.log').open('wb') as log:
            fd=msvcrt.get_osfhandle(log.fileno());os.set_handle_inheritable(fd,True)
            si=STARTUPINFO();si.cb=C.sizeof(si);si.flags=0x100;si.stdout=fd;si.stderr=fd
            command=C.create_unicode_buffer(subprocess.list2cmdline(cmd))
            # Child remains suspended until assignment succeeds. All errors terminate it.
            check(K.CreateProcessW(None,command,None,None,True,0x4|0x4000|0x400|0x08000000,envbuffer,str(ROOT),C.byref(si),C.byref(pi)),'CreateProcess suspended')
            check(K.AssignProcessToJobObject(job,pi.process),'AssignProcessToJobObject')
            if a.eco_qos:
                # Process-local energy policy; never changes the machine's power plan.
                power=POWERTHROTTLING(1,1,1)
                check(K.SetProcessInformation(pi.process,4,C.byref(power),C.sizeof(power)),'Enable process EcoQoS')
                readpower=POWERTHROTTLING(1,0,0)
                check(K.GetProcessInformation(pi.process,4,C.byref(readpower),C.sizeof(readpower)),'EcoQoS readback')
                if not readpower.control&1 or not readpower.state&1:raise RuntimeError('EcoQoS readback mismatch')
                report['ecoQoSReadback']={'version':readpower.version,'control':readpower.control,'state':readpower.state}
                event({'type':'process-eco-qos','pid':pi.pid,**report['ecoQoSReadback']})
            if K.ResumeThread(pi.thread)==0xffffffff:check(False,'ResumeThread')
            report['pid']=pi.pid;report['guardReadback']={'flags':verified.flags,'cpuRate':verified.rate,'affinity':hex(affinity)}
            start=time.monotonic();previousTime=start;previousCPU=cpu_seconds(job)
            event({'type':'started','pid':pi.pid})
            while K.WaitForSingleObject(pi.process,1000)==0x102:
                now=time.monotonic();elapsed=now-start
                if elapsed>a.max_seconds:reason='batch-time-limit';break
                cpu=cpu_seconds(job);util=(cpu-previousCPU)/(now-previousTime)/(os.cpu_count() or 1)*100;previousTime=now;previousCPU=cpu
                sample={'type':'sample','elapsedSeconds':round(elapsed,2),'processCpuPercentOfSystem':round(util,2),'cpuScope':'entire job including child processes'}
                if round(elapsed)%3==0 or elapsed<2:
                    sample.update(gpu())
                    if sample['gpuTemperatureC']>=80:reason='gpu-temperature-limit'
                    if sample['gpuMemoryMiB']>sample['gpuTotalMiB']-700:reason='gpu-memory-headroom-limit'
                if not a.preflight:
                    try:sample.update(tempfeed(feed))
                    except Exception as e:reason='cpu-temperature-feed-invalid';sample['sensorError']=str(e)
                    if sample.get('cpuTemperatureC',0)>=85:reason='cpu-temperature-limit'
                event(sample)
                if reason:break
            if reason:check(K.TerminateJobObject(job,125),'Stop guarded job')
            K.WaitForSingleObject(pi.process,5000);code=W.DWORD();check(K.GetExitCodeProcess(pi.process,C.byref(code)),'Read exit code');exitcode=code.value
            if exitcode==259:reason=reason or 'process-did-not-stop';K.TerminateProcess(pi.process,125)
        report.update(status='passed' if exitcode==0 and not reason else 'stopped',exitCode=exitcode,stopReason=reason)
    except BaseException as e:
        if pi.process:K.TerminateProcess(pi.process,125)
        if job:K.TerminateJobObject(job,125)
        import traceback
        report.update(status='refused-or-failed',error=str(e),traceback=traceback.format_exc())
    finally:
        for h in [pi.thread,pi.process,job]:
            if h:K.CloseHandle(h)
        report['finishedAt']=stamp();samples=[e['processCpuPercentOfSystem'] for e in events if 'processCpuPercentOfSystem' in e]
        report['maxObservedProcessCpuPercent']=max(samples) if samples else None
        (out/'result.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8');print(json.dumps(report,ensure_ascii=False),flush=True)
    return 0 if report['status']=='passed' else 1
if __name__=='__main__':sys.exit(main())
