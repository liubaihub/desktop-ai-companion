import bpy, json, numpy as np
from pathlib import Path
from mathutils import Vector
from mathutils.bvhtree import BVHTree
ROOT=Path(__file__).resolve().parents[2]
CHAR=ROOT/'characters/whale-maid-blue/v3'
OUT=CHAR/'reports/face-study'; OUT.mkdir(parents=True,exist_ok=True)
bpy.ops.wm.open_mainfile(filepath=str(CHAR/'source/character.blend'))
o=bpy.data.objects['Draft_High']; scene=bpy.context.scene
for m in o.data.materials:
    p=next(n for n in m.node_tree.nodes if n.type=='BSDF_PRINCIPLED')
    for k,value in [('Roughness',.8),('Metallic',0),('Specular IOR Level',.15)]:
        if k in p.inputs:
            for l in list(p.inputs[k].links): m.node_tree.links.remove(l)
            p.inputs[k].default_value=value
    for l in list(p.inputs['Normal'].links):m.node_tree.links.remove(l)
scene.view_settings.exposure=-.7
camera=scene.camera; camera.location=(0,-4,1.28)
camera.rotation_euler=(Vector((0,-.15,1.28))-camera.location).to_track_quat('-Z','Y').to_euler()
camera.data.ortho_scale=.32; scene.render.resolution_x=1000; scene.render.resolution_y=1100
scene.render.filepath=str(OUT/'face-clean.png'); bpy.ops.render.render(write_still=True)
mesh=o.data
uv=np.empty(len(mesh.loops)*2,dtype=np.float32); mesh.uv_layers.active.data.foreach_get('uv',uv); uv=uv.reshape(-1,2)
texture=next(n.image for n in o.data.materials[0].node_tree.nodes if n.type=='TEX_IMAGE' and n.image.name=='texture_pbr_20250901')
pixels=np.empty(texture.size[0]*texture.size[1]*4,dtype=np.float32);texture.pixels.foreach_get(pixels); pixels=pixels.reshape(texture.size[1],texture.size[0],4)
col=[]; face_indices=[]; positions=[];tri=[]
for p in mesh.polygons:
    v=p.center
    if 1.16<v.z<1.4 and abs(v.x)<.14 and v.y<-.06:
        face_indices.append(p.index)
        coords=[mesh.vertices[i].co[:] for i in p.vertices];positions.extend(coords)
        tri.append((len(positions)-3,len(positions)-2,len(positions)-1))
        u=uv[p.loop_start:p.loop_start+3].mean(0); px=int(u[0]*(texture.size[0]-1));py=int(u[1]*(texture.size[1]-1));col.append(pixels[py,px,:3])
bvh=BVHTree.FromPolygons(positions,tri,all_triangles=True)
landmarks={}
for name,x,z in [('eye-left',.044,1.285),('eye-right',-.044,1.285),('mouth',0,1.227),('nose',0,1.248)]:
    hits=[]
    for dx in [-.01,0,.01]:
        co,no,idx,d=bvh.ray_cast(Vector((x+dx,-1,z)),Vector((0,1,0)))
        hits.append({'x':x+dx,'z':z,'co':list(co) if co else None,'sourceFace':face_indices[idx] if idx is not None else None,'color':list(map(float,col[idx])) if idx is not None else None})
    landmarks[name]=hits
(OUT/'landmarks.json').write_text(json.dumps(landmarks,indent=2),encoding='utf-8')
# Preserve geometric inspection evidence without the source texture.
solid=bpy.data.materials.new('GeometryInspection');solid.diffuse_color=(.6,.6,.6,1);solid.use_nodes=True
p=solid.node_tree.nodes.get('Principled BSDF');p.inputs['Base Color'].default_value=(.6,.6,.6,1);p.inputs['Roughness'].default_value=.8
o.data.materials.clear();o.data.materials.append(solid)
scene.render.filepath=str(OUT/'face-solid.png');bpy.ops.render.render(write_still=True)
print('FACE_STUDY_COMPLETE',flush=True)
