"""Short four-process CPU quota test, only under run_guarded.py.
Children inherit the enclosing Windows Job Object. No model operations.
"""
import multiprocessing as mp, os, time
def work():
    end=time.monotonic()+10;x=1
    while time.monotonic()<end:x=(x*1664525+1013904223)&0xffffffff
if __name__=='__main__':
    start=time.monotonic();ps=[mp.Process(target=work) for _ in range(4)]
    for p in ps:p.start()
    for p in ps:p.join()
    print({'status':'quota-test-finished','seconds':round(time.monotonic()-start,2),'workers':len(ps),'pid':os.getpid()},flush=True)
