"""Actual MCP SDK integration check, with one supervised Blender process."""
import argparse, asyncio, base64, datetime, json, os, re, subprocess, sys, time
from pathlib import Path
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[2]
ap = argparse.ArgumentParser()
ap.add_argument('--name', required=True)
ap.add_argument('--model', action='store_true')
ap.add_argument('--patch', action='store_true')
ap.add_argument('--cut', action='store_true')
ap.add_argument('--input', default='character-face-c003.blend')
ap.add_argument('--cpu-percent',type=int,default=3)
ap.add_argument('--requests-only',action='store_true')
a = ap.parse_args()
OUT = ROOT/'characters/whale-maid-blue/v4/reports/mcp'/a.name
OUT.mkdir(parents=True, exist_ok=False)
env = os.environ.copy()
env.update(DISABLE_TELEMETRY='1', BLENDER_MCP_DISABLE_TELEMETRY='1',
           MCP_DISABLE_TELEMETRY='1', BLENDER_MCP_SAFE_MODE='1',
           BLENDER_HOST='127.0.0.1', BLENDER_PORT='9876', PYTHONUTF8='1')
ready = OUT/'ready.json'
cmd = [sys.executable, str(ROOT/'scripts/safety/run_guarded.py'), '--name',a.name,
       '--max-seconds','120','--cpu-percent',str(a.cpu_percent),'--eco-qos','--',str(ROOT/'tools/blender-4.5.14-windows-x64/blender.exe'),
       '--factory-startup','--threads','1','--python',str(ROOT/'scripts/blender/mcp-bootstrap.py'),
       '--','--ready',str(ready),'--input',a.input] + (['--model'] if a.model else []) + (['--data-only'] if a.cut else [])
guard = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         creationflags=subprocess.CREATE_NO_WINDOW)
results = {}
server_log = (OUT/'mcp-server.log').open('w', encoding='utf8')
async def check():
    for _ in range(100):
        if ready.exists(): break
        if guard.poll() is not None: raise RuntimeError('Guard exited before readiness')
        await asyncio.sleep(.5)
    else: raise RuntimeError('Blender readiness timeout')
    params=StdioServerParameters(command=sys.executable,args=[str(ROOT/'scripts/mcp/server.py')],env=env,cwd=str(ROOT))
    async def cool_down():
        # Heavy operations stay in separate phases; idle UI needs no CPU boost.
        stable=0
        for _ in range(80):
            feed=json.loads((ROOT/'tools/diagnostics/2026-10-07/sensors.json').read_text(encoding='utf-8-sig'))
            stamp=re.sub(r'(\.\d{6})\d+',r'\1',feed['updatedAt'].replace('Z','+00:00'))
            age=(datetime.datetime.now(datetime.timezone.utc)-datetime.datetime.fromisoformat(stamp)).total_seconds()
            if not -2<=age<=10:raise RuntimeError('Temperature feed stale during cooldown')
            stable=stable+1 if feed['cpuTemperatureC']<=68 else 0
            if stable>=2:return
            if guard.poll() is not None:raise RuntimeError('Guard stopped during cooldown')
            await asyncio.sleep(.5)
        raise RuntimeError('No temperature headroom for next heavy operation')
    async with stdio_client(params, errlog=server_log) as (read,write):
        async with ClientSession(read,write) as session:
            initialized=await session.initialize()
            results['serverInfo']=initialized.serverInfo.model_dump(mode='json')
            listed=await session.list_tools()
            results['tools']=[t.name for t in listed.tools]
            calls=[
                ('get_scene_info',{'fields':['details','materials','modifiers'],'limit':8},'scene'),
                ('execute_blender_code',{'code':"import bpy, json\nprint(json.dumps([{'name':o.name,'vertices':len(o.data.vertices),'faces':len(o.data.polygons),'attributes':[x.name for x in o.data.attributes]} for o in bpy.context.scene.objects if o.type=='MESH']))"},'mesh'),
                ('look',{'mode':'angles','views':['front','left','right','back'],'shading':'solid','max_size':1400},'four-views')]
            if a.patch:calls=calls[:2]
            if a.cut:calls=[]
            for name,arguments,label in calls:
                result=await asyncio.wait_for(session.call_tool(name,arguments), timeout=65)
                serial=result.model_dump(mode='json')
                for i,c in enumerate(serial.get('content',[])):
                    if c.get('type')=='image':
                        target=OUT/f'{label}-{i}.png'; target.write_bytes(base64.b64decode(c.pop('data')))
                        c['localPath']=str(target)
                results[label]=serial
                (OUT/'mcp-results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf8')
                if result.isError or any(c.get('text','').startswith(('Error','Couldn')) for c in serial.get('content',[])):
                    raise RuntimeError('MCP tool failed: '+label)
            if a.patch or a.cut:
                revision=None
                async def operation(action, label=None, **kwargs):
                    nonlocal revision
                    label=label or action
                    request={'operationId':a.name+'-'+label,'action':action,**kwargs}
                    if revision:request['revision']=revision
                    code='import bpy, json\nbpy.ops.studio.face_command(payload='+repr(json.dumps(request))+')\nprint(bpy.context.scene["StudioMCPResult"])'
                    response=await asyncio.wait_for(session.call_tool('execute_blender_code',{'code':code}),timeout=90)
                    raw=''.join(c.text for c in response.content if c.type=='text')
                    results['raw-'+label]=raw
                    if 'Code executed successfully:' not in raw:raise RuntimeError(raw)
                    payload=raw.split('Code executed successfully:',1)[1]
                    answer=json.JSONDecoder().raw_decode(payload[payload.index('{'):])[0]
                    if 'error' in answer:raise RuntimeError(answer['error'])
                    revision=answer['after']['geometrySha256']
                    results[label]=answer
                    (OUT/'mcp-results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf8')
                    return answer
                original=await operation('inspect')
                rejection_checks=[
                    ('stale-revision',{'operationId':a.name+'-stale','action':'assign','part':8,'revision':'0'*64},'Stale geometry revision'),
                    ('missing-revision',{'operationId':a.name+'-missing','action':'assign','part':8},'Explicit geometry revision required')]
                for label,request,expected in ([] if a.cut else rejection_checks):
                    code='import bpy\nbpy.ops.studio.face_command(payload='+repr(json.dumps(request))+')\nprint(bpy.context.scene["StudioMCPResult"])'
                    response=await session.call_tool('execute_blender_code',{'code':code})
                    raw=''.join(c.text for c in response.content if c.type=='text')
                    if expected not in raw:raise RuntimeError('Invalid request not rejected: '+label)
                    results[label]={'rejected':True,'expected':expected}
                if a.requests_only:
                    results['requestValidation']='passed'
                    return
                if a.cut:
                    await cool_down()
                    cut=await operation('cut')
                    # Retry the identical request, including its original revision.
                    revision=cut['before']['geometrySha256']
                    replay=await operation('cut')
                    if not replay.get('replayed'):raise RuntimeError('Cut retry was not idempotent')
                    await cool_down()
                    await operation('checkpoint',name=a.name+'-cut')
                    if not cut['after']['faceIDsUnique'] or not cut['detail']['surfaceAreaConserved']:
                        raise RuntimeError('Cut identity/lineage check failed')
                    results['cutCapability']='numerical-lineage-check-passed-independent-reread-and-visual-pending'
                    return
                await operation('checkpoint',label='before-checkpoint',name=a.name+'-before')
                capture=await operation('capture',center=[.209,-.099,.766],distance=.15)
                await operation('pick',captureId=capture['detail']['captureId'],x=.5,y=.5)
                await operation('barrier')
                grown=await operation('grow')
                if grown['detail']['addedFaces']!=0:raise RuntimeError('Barrier allowed crossing')
                await operation('barrier',label='clear-barrier',enabled=False)
                grown=await operation('grow',label='grow-unblocked')
                if not 1<=grown['detail']['addedFaces']<=3:raise RuntimeError('Expected visible one-ring neighbors')
                await operation('pick',label='repick',captureId=capture['detail']['captureId'],x=.5,y=.5)
                await operation('barrier',label='restore-barrier')
                await operation('assign',part=8)
                saved=await operation('checkpoint',name=a.name+'-patch')
                replay=await operation('checkpoint',name=a.name+'-patch')
                if not replay.get('replayed'):raise RuntimeError('Retry was not idempotent')
                if saved['after']['geometrySha256']!=original['after']['geometrySha256'] or saved['after']['uv']!=original['after']['uv']:
                    raise RuntimeError('Metadata-only patch changed geometry/UV')
                restore_path=ROOT/'characters/whale-maid-blue/v4/source'/a.input
                await session.call_tool('execute_blender_code',{'code':'import bpy\nbpy.ops.wm.open_mainfile(filepath='+repr(str(restore_path))+')'})
                await session.call_tool('execute_blender_code',{'code':"import bpy\nbpy.ops.object.mode_set(mode='OBJECT')"})
                restored=await operation('inspect',label='restore-inspect')
                if any(restored['after'][key]!=original['after'][key] for key in ['geometrySha256','uv','partCounts','barrierEdgeCount']):
                    raise RuntimeError('Restore did not recover baseline')
            # Reconnect creates a fresh socket and verifies the same live scene.
    async with stdio_client(params, errlog=server_log) as (read,write):
        async with ClientSession(read,write) as session:
            await session.initialize()
            results['reconnect']=(await session.call_tool('get_scene_info',{'limit':2})).model_dump(mode='json')
try:
    asyncio.run(check())
except BaseException as e:
    results['error']=repr(e)
finally:
    (OUT/'mcp-results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf8')
    (OUT/'done').write_text('client-finished',encoding='utf8')
    try: output,_=guard.communicate(timeout=125)
    except subprocess.TimeoutExpired:
        guard.terminate();output,_=guard.communicate(timeout=10)
    (OUT/'guard-console.log').write_bytes(output)
    server_log.close()
    results['guardExitCode']=guard.returncode
    results['status']='mcp-calls-completed-visual-review-pending' if 'error' not in results and guard.returncode==0 else 'failed'
    (OUT/'mcp-results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf8')
    print(json.dumps({'status':results['status'],'error':results.get('error'),'out':str(OUT)},ensure_ascii=False))
sys.exit(0 if results['status']!='failed' else 1)
