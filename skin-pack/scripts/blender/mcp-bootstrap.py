"""Reviewed, session-only addon loader. Always launch through run_guarded.py."""
import argparse, importlib.util, json, sys
from pathlib import Path
import bpy
from mathutils import Quaternion, Vector

ROOT = Path(__file__).resolve().parents[2]
ap = argparse.ArgumentParser()
ap.add_argument('--model', action='store_true')
ap.add_argument('--ready', required=True)
ap.add_argument('--input', default='character-face-c003.blend')
ap.add_argument('--data-only',action='store_true')
a = ap.parse_args(sys.argv[sys.argv.index('--')+1:])
def initialize():
    if a.model:
        if bpy.context.view_layer.objects.active and bpy.context.view_layer.objects.active.mode != 'OBJECT':
            bpy.ops.object.mode_set(mode='OBJECT')
        for obj in bpy.context.scene.objects:
            obj.hide_set(obj.type != 'MESH')
            if obj.type == 'MESH':
                obj.show_wire = False
                obj.show_all_edges = False
                obj.data.vertices.foreach_set('hide', [False]*len(obj.data.vertices))
                obj.data.edges.foreach_set('hide', [False]*len(obj.data.edges))
                obj.data.polygons.foreach_set('hide', [False]*len(obj.data.polygons))
    else:
        bpy.ops.object.select_all(action='SELECT')
        bpy.ops.object.delete(use_global=False)
        bpy.ops.mesh.primitive_cube_add()
    if not a.data_only and not any(area.type=='VIEW_3D' for area in bpy.context.screen.areas):
        max(bpy.context.screen.areas,key=lambda area:area.width*area.height).type='VIEW_3D'
    for area in bpy.context.screen.areas:
        if area.type == 'VIEW_3D':
            if a.data_only:
                area.type='IMAGE_EDITOR'
                continue
            space = area.spaces.active
            space.overlay.show_overlays = False
            space.shading.type = 'SOLID'
            space.shading.color_type = 'TEXTURE' if a.model else 'MATERIAL'
            space.region_3d.view_perspective = 'ORTHO'
            space.region_3d.view_rotation = Quaternion((1, 0, 0), 1.57079632679)
            space.region_3d.view_location = Vector((0, 0, .8 if a.model else 0))
            space.region_3d.view_distance = 2.6 if a.model else 5

    addon_path = ROOT/'tools/mcp-for-blender-upstream/addon.py'
    spec = importlib.util.spec_from_file_location('blender_mcp_reviewed_addon', addon_path)
    addon = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = addon
    spec.loader.exec_module(addon)
    # Keep the downloaded source intact; suppress this session's updater callback.
    addon._addon_update_check_on_startup = lambda: None
    addon.register()
    addon._blendermcp_unregister_auto_start()
    bpy.context.scene.blendermcp_auto_start_server = False
    server = addon.BlenderMCPServer(host='127.0.0.1', port=9876)
    bpy.types.blendermcp_server = server
    server.start()
    if not server.running:
        raise RuntimeError('MCP listener failed')
    bpy.context.scene.blendermcp_server_running = True
    if a.model:
        core_spec=importlib.util.spec_from_file_location('studio_face_core',ROOT/'scripts/blender/face-core.py')
        core=importlib.util.module_from_spec(core_spec)
        sys.modules[core_spec.name]=core
        core_spec.loader.exec_module(core)
        core.register(server)
    ready = Path(a.ready).resolve()
    if not ready.is_relative_to(ROOT) or ready.exists():
        raise RuntimeError('New workspace readiness record required')
    ready.write_text(json.dumps({'port':9876,'host':'127.0.0.1','file':bpy.data.filepath,
                                'model':a.model,'dataOnly':a.data_only,'background':bpy.app.background}), encoding='utf8')
    def shutdown():
        server.stop()
        bpy.ops.wm.quit_blender()
        return None
    def check_done():
        if ready.with_name('done').exists():return shutdown()
        return .5
    bpy.app.timers.register(check_done,first_interval=.5,persistent=True)
    bpy.app.timers.register(shutdown, first_interval=105,persistent=True)
    print('STUDIO_MCP_READY', flush=True)
    return None

if a.model:
    source_root=ROOT/'characters/whale-maid-blue/v4/source'
    source=(source_root/a.input).resolve()
    if source.parent!=source_root or source.suffix!='.blend':raise ValueError('Source checkpoint basename required')
    bpy.ops.wm.open_mainfile(filepath=str(source))
bpy.app.timers.register(initialize, first_interval=0.5)
