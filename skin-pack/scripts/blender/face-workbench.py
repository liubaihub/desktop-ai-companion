"""Native Blender face editing, bounded sessions and immutable checkpoints.

Run only through safety/run_guarded.py. No remote code or fabricated assets.
"""
import argparse, hashlib, json, sys, time
from pathlib import Path
import bpy, bmesh
import numpy as np
from mathutils import Quaternion, Vector

ROOT = Path(__file__).resolve().parents[2]
CHAR = ROOT / 'characters/whale-maid-blue/v4'
OUT = CHAR / 'reports/face-workbench'
SOURCE = CHAR / 'source/character-high.blend'
BASE = CHAR / 'source/character-face-base-r01.blend'
PARTS = ['head-hair', 'torso', 'arm-left', 'arm-right', 'skirt-bow', 'tail', 'leg-left', 'leg-right', 'hand-left', 'hand-right']
ap = argparse.ArgumentParser()
ap.add_argument('--stage', choices=['init', 'gui', 'audit'], required=True)
ap.add_argument('--input')
ap.add_argument('--name', default='audit')
args = ap.parse_args(sys.argv[sys.argv.index('--')+1:])
OUT.mkdir(parents=True, exist_ok=True)

def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda:f.read(1024*1024), b''): h.update(chunk)
    return h.hexdigest()

def dump(path, data):
    if path.exists(): raise RuntimeError('Existing evidence refused: '+str(path))
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf8')

def array(mesh, collection, key, count, dtype):
    a = np.empty(count, dtype=dtype)
    getattr(mesh, collection).foreach_get(key, a)
    return a

def mesh_digest(mesh):
    h = hashlib.sha256()
    for collection, key, count, dtype in [('vertices','co',len(mesh.vertices)*3,np.float32), ('loops','vertex_index',len(mesh.loops),np.int32), ('polygons','loop_total',len(mesh.polygons),np.int32)]:
        h.update(array(mesh,collection,key,count,dtype).tobytes())
    return h.hexdigest()

def materials(obj):
    return [{'name':m.name,'nodes':[(n.name,n.bl_idname,n.image.name if n.type=='TEX_IMAGE' and n.image else None) for n in m.node_tree.nodes],
             'links':[(l.from_node.name,l.from_socket.name,l.to_node.name,l.to_socket.name) for l in m.node_tree.links]} for m in obj.data.materials if m and m.use_nodes]

def mesh_obj():
    objs=[o for o in bpy.context.scene.objects if o.type=='MESH']
    if len(objs)!=1: raise RuntimeError('Explicit single source mesh required')
    return objs[0]

def attr(mesh, name, domain, values):
    a=mesh.attributes.new(name=name,type='INT',domain=domain)
    a.data.foreach_set('value',np.asarray(values,dtype=np.int32))

def audit(obj):
    m=obj.data
    selected=array(m,'polygons','select',len(m.polygons),np.bool_)
    ids=np.empty(len(m.polygons),np.int32);m.attributes['StudioFaceID'].data.foreach_get('value',ids)
    src=np.empty(len(m.polygons),np.int32);m.attributes['StudioSourceFaceID'].data.foreach_get('value',src)
    part=np.empty(len(m.polygons),np.int32);m.attributes['StudioPart'].data.foreach_get('value',part)
    counts={str(int(k)):int(v) for k,v in zip(*np.unique(part,return_counts=True))}
    barriers=np.empty(len(m.edges),np.int32);m.attributes['StudioBarrier'].data.foreach_get('value',barriers)
    uv=[]
    for layer in m.uv_layers:
        a=np.empty(len(m.loops)*2,np.float32);layer.data.foreach_get('uv',a)
        uv.append({'name':layer.name,'sha256':hashlib.sha256(a.tobytes()).hexdigest()})
    coords=array(m,'vertices','co',len(m.vertices)*3,np.float32).reshape(-1,3)
    triangles=array(m,'loops','vertex_index',len(m.loops),np.int32).reshape(-1,3)
    p=coords[triangles[selected]]
    world=np.array(obj.matrix_world,dtype=np.float32)
    p=p@world[:3,:3].T+world[:3,3] if len(p) else p
    return {'meshName':obj.name,'vertices':len(m.vertices),'faces':len(m.polygons),'geometrySha256':mesh_digest(m),
            'selectedFaceIDs':ids[selected].tolist(),'selectedSourceFaceIDs':src[selected].tolist(),
            'selectedCount':int(selected.sum()),'selectedWorldBounds':{'min':p.min(axis=(0,1)).tolist(),'max':p.max(axis=(0,1)).tolist()} if len(p) else None,
            'faceIDsUnique':len(np.unique(ids))==len(ids),'partCounts':counts,'selectedParts':part[selected].tolist(),'barrierEdgeCount':int(np.count_nonzero(barriers)),'uv':uv,'materials':materials(obj),
            'display':{'showWire':obj.show_wire,'showAllEdges':obj.show_all_edges},
            'images':[{'name':i.name,'size':list(i.size),'packed':bool(i.packed_file),'packedSha256':hashlib.sha256(i.packed_file.data).hexdigest() if i.packed_file else None} for i in bpy.data.images if i.type=='IMAGE']}

if args.stage=='init':
    if BASE.exists(): raise RuntimeError('Base exists')
    bpy.ops.wm.open_mainfile(filepath=str(SOURCE))
    obj=mesh_obj();m=obj.data;before=mesh_digest(m)
    labels=np.load(CHAR/'reports/topology/segmentation-raycast/semantic-candidates.npy')
    tri=array(m,'loops','vertex_index',len(m.loops),np.int32).reshape(-1,3)
    t=labels[tri];candidate=np.where((t[:,0]==t[:,1])&(t[:,1]==t[:,2]),t[:,0],-1)
    attr(m,'StudioFaceID','FACE',np.arange(len(m.polygons)))
    attr(m,'StudioSourceFaceID','FACE',np.arange(len(m.polygons)))
    attr(m,'StudioCandidate','FACE',candidate)
    attr(m,'StudioPart','FACE',np.full(len(m.polygons),-1))
    attr(m,'StudioBarrier','EDGE',np.zeros(len(m.edges)))
    bpy.context.scene['StudioNextFaceID']=len(m.polygons)
    bpy.context.scene['StudioSourceGeometry']=before
    obj['StudioSourceFile']=str(SOURCE)
    bpy.context.scene.render.threads_mode='FIXED';bpy.context.scene.render.threads=4
    bpy.ops.wm.save_as_mainfile(filepath=str(BASE),compress=False)
    report=audit(obj);report.update(status='face-base-created-unreviewed',source=str(SOURCE),sourceFileSha256=digest(SOURCE),base=str(BASE),baseFileSha256=digest(BASE),geometryPreserved=before==mesh_digest(m),candidateNotVerified=True)
    dump(OUT/'base-r01.json',report)
elif args.stage=='audit':
    path=Path(args.input).resolve()
    if not path.is_relative_to(CHAR/'source'):raise RuntimeError('Workspace source required')
    bpy.ops.wm.open_mainfile(filepath=str(path))
    obj=mesh_obj()
    if obj.mode!='OBJECT':bpy.ops.object.mode_set(mode='OBJECT')
    report=audit(obj);report.update(status='reread-numerical-only',path=str(path),sha256=digest(path))
    dump(OUT/(args.name+'.json'),report)
else:
    path=Path(args.input).resolve() if args.input else BASE
    if not path.is_relative_to(CHAR/'source'):raise RuntimeError('Workspace source required')
    bpy.ops.wm.open_mainfile(filepath=str(path))
    obj=mesh_obj();bpy.context.view_layer.objects.active=obj
    obj.show_wire=False;obj.show_all_edges=False
    for o in bpy.context.scene.objects:o.select_set(o==obj)
    if obj.mode!='OBJECT':bpy.ops.object.mode_set(mode='OBJECT')
    # Hide only for display. Geometry and source IDs remain present.
    m=obj.data
    co=array(m,'vertices','co',len(m.vertices)*3,np.float32).reshape(-1,3)
    w=np.array(obj.matrix_world,dtype=np.float32)
    co=co@w[:3,:3].T+w[:3,3]
    visible=(co[:,0]>.16)&(co[:,0]<.48)&(co[:,2]>.64)&(co[:,2]<1.09)
    m.vertices.foreach_set('hide',~visible)
    m.vertices.foreach_set('select',np.zeros(len(m.vertices),dtype=np.bool_))
    edges=array(m,'edges','vertices',len(m.edges)*2,np.int32).reshape(-1,2)
    m.edges.foreach_set('hide',~visible[edges].all(axis=1))
    m.edges.foreach_set('select',np.zeros(len(m.edges),dtype=np.bool_))
    tri=array(m,'loops','vertex_index',len(m.loops),np.int32).reshape(-1,3)
    m.polygons.foreach_set('hide',~visible[tri].all(axis=1))
    m.polygons.foreach_set('select',np.zeros(len(m.polygons),dtype=np.bool_))
    bpy.context.tool_settings.mesh_select_mode=(False,False,True)

    class STUDIO_OT_save(bpy.types.Operator):
        bl_idname='studio.save_checkpoint';bl_label='Studio Save Checkpoint'
        bl_options={'REGISTER'}
        def execute(self,context):
            mode=obj.mode
            if mode!='OBJECT':bpy.ops.object.mode_set(mode='OBJECT')
            n=1
            while (CHAR/f'source/character-face-c{n:03d}.blend').exists():n+=1
            target=CHAR/f'source/character-face-c{n:03d}.blend'
            data=audit(obj);data.update(status='saved-visual-and-independent-reread-pending',checkpoint=n,source=str(path))
            bpy.ops.wm.save_as_mainfile(filepath=str(target),compress=False)
            data['sha256']=digest(target);dump(OUT/f'checkpoint-c{n:03d}.json',data)
            if mode!='OBJECT':bpy.ops.object.mode_set(mode=mode)
            self.report({'INFO'},f'Checkpoint C{n:03d}: {data["selectedCount"]} faces')
            return {'FINISHED'}

    class STUDIO_OT_part(bpy.types.Operator):
        bl_idname='studio.assign_part';bl_label='Studio Assign Selected Faces';bl_options={'REGISTER','UNDO'}
        part:bpy.props.EnumProperty(items=[('-1','Pending','Unverified')]+[(str(i),name,name) for i,name in enumerate(PARTS)])
        def execute(self,context):
            bm=bmesh.from_edit_mesh(obj.data);layer=bm.faces.layers.int.get('StudioPart')
            selected=[f for f in bm.faces if f.select and not f.hide]
            if not selected:self.report({'ERROR'},'Select visible faces first');return {'CANCELLED'}
            for f in selected:f[layer]=int(self.part)
            bmesh.update_edit_mesh(obj.data,loop_triangles=False,destructive=False)
            self.report({'INFO'},f'{len(selected)} faces -> {self.part}');return {'FINISHED'}
        def invoke(self,context,event):return context.window_manager.invoke_props_dialog(self)

    class STUDIO_OT_refine(bpy.types.Operator):
        bl_idname='studio.refine_faces';bl_label='Studio Cut Selected Faces';bl_options={'REGISTER','UNDO'}
        def execute(self,context):
            bm=bmesh.from_edit_mesh(obj.data);selected=[f for f in bm.faces if f.select and not f.hide]
            if not selected or len(selected)>100:self.report({'ERROR'},'Select 1..100 visible faces for local cuts');return {'CANCELLED'}
            idlayer=bm.faces.layers.int.get('StudioFaceID');srclayer=bm.faces.layers.int.get('StudioSourceFaceID')
            oldids={f[idlayer] for f in bm.faces};edges={e for f in selected for e in f.edges}
            origins={f[idlayer]:f[srclayer] for f in selected}
            result=bmesh.ops.subdivide_edges(bm,edges=list(edges),cuts=1,use_grid_fill=True)
            # Attribute interpolation is not an identity policy: explicitly fix duplicated IDs.
            seen=set();nextid=int(context.scene['StudioNextFaceID'])
            for f in bm.faces:
                fid=f[idlayer]
                if fid in seen or fid not in oldids:
                    f[idlayer]=nextid;nextid+=1
                seen.add(f[idlayer])
            context.scene['StudioNextFaceID']=nextid
            bmesh.ops.triangulate(bm,faces=[f for f in bm.faces if len(f.verts)>3])
            seen=set()
            for f in bm.faces:
                if f[idlayer] in seen:f[idlayer]=nextid;nextid+=1
                seen.add(f[idlayer])
            context.scene['StudioNextFaceID']=nextid
            context.scene['StudioLastCutSourceIDs']=json.dumps(sorted(set(origins.values())))
            bmesh.update_edit_mesh(obj.data,loop_triangles=True,destructive=True)
            self.report({'INFO'},'Local cut completed; inspect and save checkpoint');return {'FINISHED'}

    class STUDIO_OT_barrier(bpy.types.Operator):
        bl_idname='studio.mark_barrier';bl_label='Studio Mark Selection Boundary';bl_options={'REGISTER','UNDO'}
        def execute(self,context):
            bm=bmesh.from_edit_mesh(obj.data);layer=bm.edges.layers.int.get('StudioBarrier');count=0
            for e in bm.edges:
                if any(f.select for f in e.link_faces) and not all(f.select for f in e.link_faces):e[layer]=1;count+=1
            bmesh.update_edit_mesh(obj.data,loop_triangles=False,destructive=False)
            self.report({'INFO'},f'{count} barrier edges');return {'FINISHED'}

    class STUDIO_OT_grow(bpy.types.Operator):
        bl_idname='studio.grow_faces';bl_label='Studio Grow One Face Ring';bl_options={'REGISTER','UNDO'}
        def execute(self,context):
            bm=bmesh.from_edit_mesh(obj.data);layer=bm.edges.layers.int.get('StudioBarrier')
            add={n for f in bm.faces if f.select for e in f.edges if e[layer]==0 for n in e.link_faces if not n.hide}
            for f in add:f.select_set(True)
            bm.select_flush_mode();bmesh.update_edit_mesh(obj.data,loop_triangles=False,destructive=False)
            return {'FINISHED'}

    class STUDIO_PT_panel(bpy.types.Panel):
        bl_label='Face Workbench';bl_idname='STUDIO_PT_panel';bl_space_type='VIEW_3D';bl_region_type='UI';bl_category='Face Studio'
        def draw(self,context):
            l=self.layout;l.label(text='B0 - unverified source faces')
            l.operator('studio.assign_part');l.operator('studio.mark_barrier');l.operator('studio.grow_faces');l.operator('studio.refine_faces');l.separator();l.operator('studio.save_checkpoint')
            l.label(text='Cuts / labels: Ctrl Z to undo')
            l.label(text='Never bind before visual review')

    for cls in [STUDIO_OT_save,STUDIO_OT_part,STUDIO_OT_refine,STUDIO_OT_barrier,STUDIO_OT_grow,STUDIO_PT_panel]:bpy.utils.register_class(cls)
    def studio_menu(self,context):
        self.layout.separator()
        for op in ['save_checkpoint','assign_part','mark_barrier','grow_faces','refine_faces']:self.layout.operator('studio.'+op)
    bpy.types.VIEW3D_MT_edit_mesh.append(studio_menu)
    km=bpy.context.window_manager.keyconfigs.addon.keymaps.new(name='Mesh',space_type='EMPTY')
    for key,operator in [('S','save_checkpoint'),('G','grow_faces'),('R','refine_faces'),('B','mark_barrier')]:
        km.keymap_items.new('studio.'+operator,key,'PRESS',ctrl=True,alt=True)
    hand_key=km.keymap_items.new('studio.assign_part','H','PRESS',ctrl=True,alt=True)
    hand_key.properties.part='8'
    def setup():
        bpy.ops.object.mode_set(mode='EDIT')
        bm=bmesh.from_edit_mesh(obj.data)
        for f in bm.faces:
            if f.hide:f.hide_set(True)
        bm.select_flush_mode()
        bmesh.update_edit_mesh(obj.data,loop_triangles=False,destructive=False)
        for o in bpy.context.scene.objects:
            if o.type!='MESH':o.hide_set(True)
        for area in bpy.context.screen.areas:
            if area.type=='VIEW_3D':
                s=area.spaces.active;s.shading.type='SOLID';s.shading.color_type='TEXTURE';s.shading.show_shadows=False;s.shading.show_cavity=False
                s.overlay.show_floor=False;s.overlay.show_axis_x=False;s.overlay.show_axis_y=False
                s.overlay.show_faces=True;s.overlay.show_text=True;s.show_region_ui=True;s.overlay.show_wireframes=False
                if hasattr(s.overlay,'show_edges'):s.overlay.show_edges=False
                if hasattr(s.overlay,'show_face_center'):s.overlay.show_face_center=False
                s.shading.color_type='TEXTURE'
                s.shading.light='STUDIO'
                s.region_3d.view_rotation=Quaternion((1,0,0),1.57079632679)
                s.region_3d.view_perspective='ORTHO';s.region_3d.view_location=Vector((.32,0,.86));s.region_3d.view_distance=.6
        print('FACE_STUDIO_READY',flush=True)
        return None
    bpy.app.timers.register(setup,first_interval=.5)
    def finish_session():
        bpy.ops.studio.save_checkpoint()
        bpy.ops.wm.quit_blender()
        return None
    bpy.app.timers.register(finish_session,first_interval=95)
