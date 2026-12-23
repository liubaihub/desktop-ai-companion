"""Read-only v4 topology arrays for independent connectivity analysis."""
import bpy, json
import numpy as np
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
CHAR=ROOT/'characters/whale-maid-blue/v4'
OUT=CHAR/'reports/topology'; OUT.mkdir(exist_ok=True,parents=True)
if (OUT/'arrays.json').exists(): raise RuntimeError('Existing topology extraction refused')
bpy.ops.wm.open_mainfile(filepath=str(CHAR/'source/character-high.blend'))
objects=[o for o in bpy.context.scene.objects if o.type=='MESH']
if len(objects)!=1: raise RuntimeError('Extractor requires explicit handling of multi-object sources')
obj=objects[0]; mesh=obj.data
co=np.empty(len(mesh.vertices)*3,dtype=np.float32); mesh.vertices.foreach_get('co',co); co=co.reshape(-1,3)
matrix=np.array(obj.matrix_world,dtype=np.float32)
co=co@matrix[:3,:3].T+matrix[:3,3]
edges=np.empty(len(mesh.edges)*2,dtype=np.int32); mesh.edges.foreach_get('vertices',edges); edges=edges.reshape(-1,2)
counts=np.empty(len(mesh.polygons),dtype=np.int32); mesh.polygons.foreach_get('loop_total',counts)
if not np.all(counts==3): raise RuntimeError('Expected source triangles; no destructive triangulation permitted')
loops=np.empty(len(mesh.loops),dtype=np.int32); mesh.loops.foreach_get('vertex_index',loops)
uv=np.empty(len(mesh.loops)*2,dtype=np.float32); mesh.uv_layers.active.data.foreach_get('uv',uv)
for name,arr in [('vertices',co),('edges',edges),('triangles',loops.reshape(-1,3)),('loop-uv',uv.reshape(-1,2))]: np.save(str(OUT/(name+'.npy')),arr)
(OUT/'arrays.json').write_text(json.dumps({'status':'read-only-arrays-extracted','vertices':len(co),'edges':len(edges),'triangles':len(counts),'sourceMesh':obj.name,'sourceModified':False},indent=2),encoding='utf8')
