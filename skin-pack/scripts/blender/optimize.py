"""Isolate the existing facial surface and test UV-preserving decimation.
All changes are confined to v3; high resolution source remains in character-high.blend.
"""
import bpy, bmesh, json, numpy as np, shutil
from pathlib import Path
from mathutils import Vector
ROOT=Path(__file__).resolve().parents[2]; CHAR=ROOT/'characters/whale-maid-blue/v3'
OUT=CHAR/'reports/optimization';OUT.mkdir(parents=True,exist_ok=True)
src=CHAR/'source/character.blend'; high=CHAR/'source/character-high.blend'
if not high.exists():shutil.copy2(src,high)
bpy.ops.wm.open_mainfile(filepath=str(high))
scene=bpy.context.scene; o=bpy.data.objects['Draft_High'];mesh=o.data
co=np.empty(len(mesh.vertices)*3,np.float32);mesh.vertices.foreach_get('co',co);co=co.reshape(-1,3)
idx=np.empty(len(mesh.loops),np.int32);mesh.loops.foreach_get('vertex_index',idx);idx=idx.reshape(-1,3)
uv=np.empty(len(mesh.loops)*2,np.float32);mesh.uv_layers.active.data.foreach_get('uv',uv);uv=uv.reshape(-1,3,2).mean(1)
texture=next(n.image for n in o.data.materials[0].node_tree.nodes if n.type=='TEX_IMAGE' and n.image.name=='texture_pbr_20250901')
pixels=np.empty(texture.size[0]*texture.size[1]*4,np.float32);texture.pixels.foreach_get(pixels);pixels=pixels.reshape(texture.size[1],texture.size[0],4)
colors=pixels[np.clip((uv[:,1]*(texture.size[1]-1)).astype(int),0,texture.size[1]-1),np.clip((uv[:,0]*(texture.size[0]-1)).astype(int),0,texture.size[0]-1),:3]
c=co[idx].mean(1);x,y,z=c.T
eye=(((x+.064)/.028)**2+((z-1.281)/.026)**2<1)|(((x-.030)/.028)**2+((z-1.281)/.026)**2<1)
skin=(colors[:,0]>.50)&(colors[:,0]>colors[:,2]*1.015)&(colors[:,1]>.32)
select=(y<-.115)&(z>1.183)&(z<1.338)&(x>-.123)&(x<.098)&(skin|eye)
print('FACIAL_SOURCE_FACES',int(select.sum()),flush=True)
bpy.ops.object.select_all(action='DESELECT');o.select_set(True);bpy.context.view_layer.objects.active=o
bpy.context.tool_settings.mesh_select_mode=(False,False,True)
mesh.vertices.foreach_set('select',np.zeros(len(mesh.vertices),dtype=bool))
mesh.edges.foreach_set('select',np.zeros(len(mesh.edges),dtype=bool))
mesh.polygons.foreach_set('select',select)
bpy.ops.object.mode_set(mode='EDIT')
bpy.ops.mesh.separate(type='SELECTED');bpy.ops.object.mode_set(mode='OBJECT')
face=next(ob for ob in bpy.context.selected_objects if ob !=o)
face.name='Head';face.data.name='Head';o.name='Body';o.data.name='Body'
assert len(o.data.polygons)>1000000 and 0<len(face.data.polygons)<100000, 'Facial segmentation failed; refuse empty body or whole-body morph mesh'
statistics=[]
for ob,ratio in [(o,.064),(face,.30)]:
    before=len(ob.data.polygons);bpy.context.view_layer.objects.active=ob
    # glTF duplicates vertices at UV/normal seams; weld geometric positions,
    # keeping UVs as loop data, before collapse to prevent disconnected slivers.
    bm=bmesh.new();bm.from_mesh(ob.data)
    prior=len(bm.verts)
    bmesh.ops.remove_doubles(bm,verts=list(bm.verts),dist=.000002)
    bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
    merged=prior-len(bm.verts);bm.to_mesh(ob.data);bm.free()
    try:bpy.ops.mesh.customdata_custom_splitnormals_clear()
    except RuntimeError:pass
    m=ob.modifiers.new('UV-preserving runtime reduction','DECIMATE');m.ratio=ratio;m.use_collapse_triangulate=True
    bpy.ops.object.modifier_apply(modifier=m.name)
    for p in ob.data.polygons:p.use_smooth=True
    statistics.append({'mesh':ob.name,'beforeTriangles':before,'afterTriangles':len(ob.data.polygons),'vertices':len(ob.data.vertices),'ratio':ratio,'weldedVertices':merged})
    # Original maps stay embedded; adjust source-generated overly reflective shading.
    for mat in ob.data.materials:
        p=next(n for n in mat.node_tree.nodes if n.type=='BSDF_PRINCIPLED')
        for k,val in [('Roughness',.7),('Metallic',0),('Specular IOR Level',.20)]:
            if k in p.inputs:
                for link in list(p.inputs[k].links):mat.node_tree.links.remove(link)
                p.inputs[k].default_value=val
        for link in list(p.inputs['Normal'].links):mat.node_tree.links.remove(link)
scene.view_settings.view_transform='AgX';scene.view_settings.exposure=0
scene.render.resolution_x=800;scene.render.resolution_y=1000
scene.cycles.samples=32
cam=scene.camera
def render(name,loc,target,scale):
    cam.location=loc;cam.rotation_euler=(Vector(target)-cam.location).to_track_quat('-Z','Y').to_euler();cam.data.ortho_scale=scale
    scene.render.filepath=str(OUT/(name+'.png'));print('RENDER',name,flush=True);bpy.ops.render.render(write_still=True)
for name,loc in [('front',(0,-4,.8)),('left',(4,0,.8)),('right',(-4,0,.8)),('back',(0,4,.8))]:render(name,loc,(0,0,.78),1.78)
render('face',(0,-4,1.28),(-.018,-.16,1.28),.34)
bpy.ops.wm.save_as_mainfile(filepath=str(CHAR/'source/character-work.blend'),compress=False)
(OUT/'mesh-report.json').write_text(json.dumps({'statistics':statistics,'totalTriangles':sum(x['afterTriangles'] for x in statistics),'materialChange':'source-generated reflectivity toned down; original 4K maps preserved in high source','status':'candidate-awaiting-visual-review'},indent=2),encoding='utf-8')
print('OPTIMIZATION_COMPLETE',flush=True)
