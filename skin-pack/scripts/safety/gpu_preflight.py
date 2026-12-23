"""Tiny OptiX render probe. Run only with run_guarded.py --preflight <=30s.
No production model loading. No CPU rendering/denoising fallback.
"""
import bpy, json, os, subprocess, time
from pathlib import Path
from mathutils import Vector
ROOT=Path(__file__).resolve().parents[2];OUT=ROOT/'tools/diagnostics/2026-10-07'
report={'status':'initializing','blender':bpy.app.version_string,'pid':os.getpid(),'modelLoaded':False}
def save(): (OUT/'gpu-device-probe.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
prefs=bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type='OPTIX';prefs.get_devices()
devices=[]
for device in prefs.devices:
    device.use=device.type=='OPTIX' and 'RTX 4050' in device.name
    devices.append({'name':device.name,'type':device.type,'use':device.use,'id':device.id})
report['devices']=devices
if not any(d['use'] for d in devices):
    report['status']='refused-no-rtx4050-optix';save();raise RuntimeError('RTX 4050 OptiX unavailable; CPU fallback forbidden')
scene.render.engine='CYCLES';scene.cycles.device='GPU'
scene.render.threads_mode='FIXED';scene.render.threads=4
scene.cycles.use_denoising=True;scene.cycles.denoiser='OPTIX'
scene.cycles.samples=64;scene.cycles.max_bounces=4
scene.render.resolution_x=384;scene.render.resolution_y=384;scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG';scene.render.filepath=str(OUT/'gpu-preflight.png')
bpy.ops.mesh.primitive_uv_sphere_add(segments=24,ring_count=16,location=(0,0,0))
m=bpy.data.materials.new('ProbeBlue');m.diffuse_color=(.12,.28,.65,1);bpy.context.object.data.materials.append(m)
bpy.ops.object.light_add(type='AREA',location=(2,-2,3));bpy.context.object.data.energy=200;bpy.context.object.data.size=3
bpy.ops.object.camera_add(location=(0,-4,1));camera=bpy.context.object;camera.rotation_euler=(-camera.location).to_track_quat('-Z','Y').to_euler();scene.camera=camera
scene.world=bpy.data.worlds.new('ProbeWorld');scene.world.use_nodes=True;scene.world.node_tree.nodes['Background'].inputs[1].default_value=.2
report.update(status='configured-render-pending',backend=prefs.compute_device_type,renderDevice=scene.cycles.device,denoiser=scene.cycles.denoiser,threads=scene.render.threads);save()
print('PREFLIGHT_SELECTED_DEVICE',json.dumps(report),flush=True)
start=time.monotonic();bpy.ops.render.render(write_still=True)
report['renderSeconds']=round(time.monotonic()-start,3)
result=subprocess.run(['nvidia-smi','--query-compute-apps=pid,process_name,used_gpu_memory','--format=csv,noheader'],capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=3,creationflags=0x08000000)
report['matchingNvidiaComputeProcessLines']=[line for line in result.stdout.splitlines() if line.strip().split(',')[0]==str(os.getpid())]
report['nvidiaProcessQueryExitCode']=result.returncode
report['imageBytes']=(OUT/'gpu-preflight.png').stat().st_size
report['status']='optix-rendered' if report['matchingNvidiaComputeProcessLines'] else 'rendered-device-evidence-incomplete'
save();print('GPU_PREFLIGHT_RESULT',json.dumps(report),flush=True)
if report['status']!='optix-rendered':raise RuntimeError('Actual NVIDIA compute process evidence absent; acceptance incomplete')
