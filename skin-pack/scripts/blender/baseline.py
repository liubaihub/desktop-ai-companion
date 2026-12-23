"""Read the preserved GLB, create a real editable baseline and render inspection views.
Run with the workspace portable Blender, --background --python this_file.
No rig/morph acceptance is asserted by this script.
"""
import bpy, json, math, sys
from pathlib import Path
from mathutils import Vector
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
CHAR = ROOT / 'characters/whale-maid-blue/v3'
OUT = CHAR / 'reports/baseline'
OUT.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(CHAR / 'generation/model-draft.glb'))
meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
original = []
for o in meshes:
    original.append({'name':o.name, 'matrixWorld':[list(r) for r in o.matrix_world], 'vertices':len(o.data.vertices), 'polygons':len(o.data.polygons)})
    bpy.context.view_layer.objects.active = o
    o.select_set(True)
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    o.select_set(False)
points = [v.co.copy() for o in meshes for v in o.data.vertices]
lo = Vector(tuple(min(v[i] for v in points) for i in range(3)))
hi = Vector(tuple(max(v[i] for v in points) for i in range(3)))
scale = 1.55 / (hi.z - lo.z)
center = Vector(((lo.x+hi.x)/2,(lo.y+hi.y)/2,lo.z))
for o in meshes:
    for v in o.data.vertices: v.co = (v.co - center) * scale
    o.data.update()
    o.name = 'Draft_High'
    o.data.name = 'Draft_High'
    # Preserve source material. Inspection uses a copy without exaggerated specular.
    for m in o.data.materials:
        if m and m.use_nodes:
            p = next((n for n in m.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
            if p and 'Specular IOR Level' in p.inputs: p.inputs['Specular IOR Level'].default_value = .25
    a = np.empty(len(o.data.vertices)*3,dtype=np.float32)
    o.data.vertices.foreach_get('co',a)
    np.save(str(OUT/'vertices.npy'),a.reshape(-1,3))
    poly = np.array([tuple(p.vertices) for p in o.data.polygons], dtype=np.int32)
    np.save(str(OUT/'triangles.npy'),poly)
scene = bpy.context.scene
scene.unit_settings.system = 'METRIC'
scene.unit_settings.scale_length = 1
scene.render.engine = 'CYCLES'
scene.cycles.samples = 24
scene.cycles.use_denoising = True
try:
    prefs = bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type = 'CUDA'
    prefs.get_devices()
    for d in prefs.devices: d.use = d.type == 'CUDA'
    if any(d.use for d in prefs.devices): scene.cycles.device = 'GPU'
except Exception as e: print('CPU rendering fallback:', str(e), flush=True)
scene.world = bpy.data.worlds.new('StudioWorld')
scene.world.use_nodes = True
scene.world.node_tree.nodes['Background'].inputs[0].default_value = (.55,.62,.72,1)
scene.world.node_tree.nodes['Background'].inputs[1].default_value = .55
scene.view_settings.view_transform = 'Standard'
scene.render.image_settings.file_format = 'PNG'
scene.render.film_transparent = False
scene.render.resolution_percentage = 100
scene.render.resolution_x = 800
scene.render.resolution_y = 1000
def aim(o,p): o.rotation_euler=(Vector(p)-o.location).to_track_quat('-Z','Y').to_euler()
for name,loc,power,size in [('Key',(2,-3,3),350,4),('Fill',(-2,-2,2),180,3),('Rim',(0,3,3),250,3)]:
    dat=bpy.data.lights.new(name,'AREA'); dat.energy=power; dat.shape='DISK'; dat.size=size
    ob=bpy.data.objects.new(name,dat); scene.collection.objects.link(ob); ob.location=loc; aim(ob,(0,0,.9))
dat=bpy.data.cameras.new('InspectionCamera'); camera=bpy.data.objects.new('InspectionCamera',dat); scene.collection.objects.link(camera)
scene.camera=camera; dat.type='ORTHO'; dat.ortho_scale=1.78
def render(name,loc,target=(0,0,.78),ortho=1.78):
    camera.location=loc; aim(camera,target); dat.ortho_scale=ortho
    scene.render.filepath=str(OUT/(name+'.png'))
    print('RENDER',name,flush=True); bpy.ops.render.render(write_still=True)
render('front-candidate',(0,-4,.82))
render('back-candidate',(0,4,.82))
render('left-candidate',(4,0,.82))
render('right-candidate',(-4,0,.82))
render('face-front-candidate',(0,-4,1.25),(0,0,1.25),.44)
render('face-back-candidate',(0,4,1.25),(0,0,1.25),.44)
scene.render.resolution_x=720; scene.render.resolution_y=900
for angle in range(0,360,45):
    t=math.radians(angle); render('turn-%03d'%angle,(4*math.sin(t),-4*math.cos(t),.9))
for img in bpy.data.images:
    if img.source not in {'GENERATED','VIEWER'}:
        try: img.pack()
        except Exception: pass
camera.location=(0,-4,.82); aim(camera,(0,0,.78)); dat.ortho_scale=1.78
bpy.ops.wm.save_as_mainfile(filepath=str(CHAR/'source/character.blend'),compress=False)
report={'blender':bpy.app.version_string,'originalObjects':original,'normalization':{'sourceMin':list(lo),'sourceMax':list(hi),'scale':scale,'translationBeforeScale':list(-center),'heightMeters':1.55,'heightNote':'display normalization, not inferred physical height'},'status':'baseline-rendered-not-yet-visually-reviewed','frontDirection':'pending visual review','evidence':[p.name for p in OUT.glob('*.png')]}
(OUT/'inspection.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print('BASELINE_COMPLETE',flush=True)
