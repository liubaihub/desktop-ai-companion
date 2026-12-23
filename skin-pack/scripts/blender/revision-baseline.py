"""v4 immutable source inspection. Must run through safety/run_guarded.py.
Import/save and each individual render are separate bounded jobs.
No reduction, material rewiring, weights or facial patches.
"""
import argparse, json, os, sys, time, subprocess, threading
from pathlib import Path
import bpy
from mathutils import Vector, Matrix

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('--stage', choices=['import', 'render'], required=True)
parser.add_argument('--view', choices=['minus-y', 'plus-y', 'minus-x', 'plus-x', 'face-minus-y', 'face-plus-y', 'hand-minus-y', 'hand-plus-x', 'hand-oblique', 'apron-minus-y'], default='minus-y')
parser.add_argument('--tag', default='')
parser.add_argument('--source', choices=['high','parts','parts-raycast'], default='high')
parser.add_argument('--source-file', help='Existing immutable source filename inside this character source directory')
args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
if args.tag and not args.tag.replace('-', '').isalnum(): raise RuntimeError('Invalid inspection tag')
CHAR = ROOT / 'characters/whale-maid-blue/v4'
OUT = CHAR / 'reports/baseline'
SOURCE = CHAR / ('source/character-high.blend' if args.source=='high' else 'source/parts-inspection.blend' if args.source=='parts' else 'source/parts-raycast.blend')
if args.source_file:
    if args.stage!='render' or Path(args.source_file).name!=args.source_file:raise RuntimeError('Source override accepts a render-only basename')
    SOURCE=CHAR/'source'/args.source_file
    if not SOURCE.is_file():raise RuntimeError('Actual source required')
if not CHAR.is_dir(): raise RuntimeError('v4 must be initialized only after thermal admission')
OUT.mkdir(exist_ok=True, parents=True)

def write(name, data):
    (OUT / name).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf8')

def material_record():
    records = []
    for mat in bpy.data.materials:
        if not mat.use_nodes: continue
        records.append({'name': mat.name, 'nodes': [{'name': n.name, 'type': n.bl_idname, 'image': n.image.name if n.type == 'TEX_IMAGE' and n.image else None} for n in mat.node_tree.nodes],
                        'links': [{'fromNode': l.from_node.name, 'fromSocket': l.from_socket.name, 'toNode': l.to_node.name, 'toSocket': l.to_socket.name} for l in mat.node_tree.links]})
    return records

def configure_gpu():
    prefs = bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type = 'OPTIX'
    prefs.get_devices()
    devices = []
    for dev in prefs.devices:
        dev.use = dev.type == 'OPTIX' and 'RTX 4050' in dev.name
        devices.append({'name': dev.name, 'type': dev.type, 'use': dev.use})
    if not any(d['use'] for d in devices): raise RuntimeError('Verified RTX4050 OptiX device required')
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'GPU'
    scene.render.threads_mode = 'FIXED'
    scene.render.threads = 4
    scene.cycles.samples = 192
    scene.cycles.max_bounces = 4
    scene.cycles.use_denoising = False  # Preserve a raw sharpness baseline.
    scene.cycles.denoiser = 'OPTIX'
    scene.render.use_persistent_data = True
    return devices

def aim(obj, target): obj.rotation_euler = (Vector(target) - obj.location).to_track_quat('-Z', 'Y').to_euler()

if args.stage == 'import':
    if args.source!='high': raise RuntimeError('Import creates high source only')
    if SOURCE.exists(): raise RuntimeError('Existing high source must not be overwritten')
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(CHAR / 'generation/model-draft.glb'))
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    if not meshes: raise RuntimeError('No actual mesh imported')
    before_materials = material_record()
    corners = [o.matrix_world @ Vector(c) for o in meshes for c in o.bound_box]
    lo = Vector([min(v[i] for v in corners) for i in range(3)])
    hi = Vector([max(v[i] for v in corners) for i in range(3)])
    if hi.z <= lo.z: raise RuntimeError('Invalid bounds')
    scale = 1.55 / (hi.z - lo.z)
    center = Vector(((lo.x+hi.x)/2, (lo.y+hi.y)/2, lo.z))
    transform = Matrix.Scale(scale, 4) @ Matrix.Translation(-center)
    # Transform root objects once; preserve the imported geometry, UVs and all materials.
    for obj in list(bpy.context.scene.objects):
        if obj.parent is None: obj.matrix_world = transform @ obj.matrix_world
    bpy.context.view_layer.update()
    report = {'status': 'imported-source-preserved-visual-review-pending', 'blender': bpy.app.version_string,
              'meshObjects': [{'name': o.name, 'vertices': len(o.data.vertices), 'polygons': len(o.data.polygons), 'uvLayers': [uv.name for uv in o.data.uv_layers]} for o in meshes],
              'normalization': {'sourceMin': list(lo), 'sourceMax': list(hi), 'scale': scale, 'displayHeightMeters': 1.55},
              'images': [{'name': im.name, 'size': list(im.size), 'packed': bool(im.packed_file)} for im in bpy.data.images if im.type == 'IMAGE'],
              'materials': before_materials, 'materialsUnchanged': before_materials == material_record()}
    configure_gpu()
    scene = bpy.context.scene
    scene.unit_settings.system = 'METRIC'
    scene.view_settings.view_transform = 'Standard'
    scene.view_settings.exposure = 0
    scene.view_settings.gamma = 1
    scene.world = bpy.data.worlds.new('RevisionInspectionWorld')
    scene.world.use_nodes = True
    scene.world.node_tree.nodes['Background'].inputs['Color'].default_value = (.55, .62, .72, 1)
    scene.world.node_tree.nodes['Background'].inputs['Strength'].default_value = .45
    for name, loc, power, size in [('Key', (2,-3,3), 300, 4), ('Fill', (-2,-2,2), 150, 3), ('Rim', (0,3,3), 200, 3)]:
        data = bpy.data.lights.new(name, 'AREA'); data.energy = power; data.size = size
        obj = bpy.data.objects.new(name, data); scene.collection.objects.link(obj); obj.location = loc; aim(obj, (0,0,.9))
    data = bpy.data.cameras.new('RevisionCamera'); data.type = 'ORTHO'; data.ortho_scale = 1.78
    camera = bpy.data.objects.new('RevisionCamera', data); scene.collection.objects.link(camera); scene.camera = camera
    camera.location = (0,-4,.78); aim(camera, (0,0,.78))
    bpy.ops.wm.save_as_mainfile(filepath=str(SOURCE), compress=False)
    write('import.json', report)
else:
    bpy.ops.wm.open_mainfile(filepath=str(SOURCE))
    devices = configure_gpu()
    scene = bpy.context.scene
    scene.view_settings.exposure = -1
    if args.source!='high':
        scene.view_settings.exposure = 0
        scene.cycles.samples = 16
    camera = scene.camera
    views = {'minus-y': ((0,-4,.78),(0,0,.78),1.78), 'plus-y': ((0,4,.78),(0,0,.78),1.78),
             'minus-x': ((-4,0,.78),(0,0,.78),1.78), 'plus-x': ((4,0,.78),(0,0,.78),1.78),
             'face-minus-y': ((0,-4,1.27),(0,0,1.27),.42), 'face-plus-y': ((0,4,1.27),(0,0,1.27),.42),
             'hand-minus-y': ((.32,-4,.83),(.32,0,.83),.40),
             'hand-plus-x': ((4,-.08,.77),(.25,-.08,.77),.30),
             'hand-oblique': ((2.5,-4,.9),(.25,-.05,.77),.30),
             'apron-minus-y': ((0,-4,.52),(0,0,.52),.65)}
    loc, target, ortho = views[args.view]
    camera.location = loc; aim(camera, target); camera.data.ortho_scale = ortho
    scene.render.resolution_x = 960; scene.render.resolution_y = 1200; scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    basename = args.view + ('-' + args.tag if args.tag else '')
    output = OUT / (basename + '.png')
    if output.exists(): raise RuntimeError('Existing inspection image must not be overwritten')
    scene.render.filepath = str(output)
    report = {'status': 'render-pending', 'view': args.view, 'directionSemantics': 'axis-candidate-pending-visual-check', 'devices': devices, 'pid': os.getpid(), 'samples': scene.cycles.samples, 'denoising': False, 'exposure': scene.view_settings.exposure, 'viewTransform': scene.view_settings.view_transform,
              'camera': {'position': list(camera.location), 'target': target, 'orthoScale': ortho}, 'source': str(SOURCE)}
    write(basename + '.json', report)
    # Sample during rendering: a post-render-only query can miss a released context.
    lines = []; query_errors = []; stop_sampling = threading.Event()
    def sample_device():
        while not stop_sampling.is_set():
            try:
                proc = subprocess.run(['nvidia-smi', '--query-compute-apps=pid,process_name,used_gpu_memory', '--format=csv,noheader'], capture_output=True, text=True, encoding='utf8', errors='replace', timeout=3, creationflags=0x08000000)
                for line in proc.stdout.splitlines():
                    if line.strip().split(',')[0] == str(os.getpid()) and line not in lines: lines.append(line)
            except Exception as exc: query_errors.append(str(exc))
            stop_sampling.wait(.25)
    sampler = threading.Thread(target=sample_device, daemon=True); sampler.start()
    start = time.monotonic()
    try: bpy.ops.render.render(write_still=True)
    finally: stop_sampling.set(); sampler.join(timeout=4)
    report.update(status='rendered-visual-review-pending' if lines else 'device-evidence-failed', renderSeconds=round(time.monotonic()-start,2), matchingNvidiaComputeProcessLines=lines, imageBytes=output.stat().st_size)
    report['deviceQueryErrors'] = query_errors
    write(basename + '.json', report)
    if not lines: raise RuntimeError('Actual NVIDIA process evidence required')
