"""Reread both files and compare every unmodified face by persistent ID."""
import argparse, hashlib, json, sys
from pathlib import Path
import bpy, numpy as np
ROOT=Path(__file__).resolve().parents[2]
CHAR=ROOT/'characters/whale-maid-blue/v4'
ap=argparse.ArgumentParser();ap.add_argument('--name',required=True)
a=ap.parse_args(sys.argv[sys.argv.index('--')+1:])
def read(name):
    bpy.ops.wm.open_mainfile(filepath=str(CHAR/'source'/name))
    mesh=next(o.data for o in bpy.data.objects if o.type=='MESH')
    def get(collection,key,count,dtype):
        array=np.empty(count,dtype);collection.foreach_get(key,array);return array
    count=len(mesh.polygons)
    ids=get(mesh.attributes['StudioFaceID'].data,'value',count,np.int32)
    tri=get(mesh.loops,'vertex_index',len(mesh.loops),np.int32).reshape(-1,3)
    order=np.argsort(tri,axis=1)
    uv=get(mesh.uv_layers.active.data,'uv',len(mesh.loops)*2,np.float32).reshape(-1,3,2)
    normals=get(mesh.corner_normals,'vector',len(mesh.loops)*3,np.float32).reshape(-1,3,3)
    return {'ids':ids,'verts':get(mesh.vertices,'co',len(mesh.vertices)*3,np.float32).reshape(-1,3),
        'tri':np.take_along_axis(tri,order,axis=1),
        'uv':np.take_along_axis(uv,order[:,:,None],axis=1),
        'normals':np.take_along_axis(normals,order[:,:,None],axis=1),
        'encodedNormals':np.take_along_axis(get(mesh.attributes['custom_normal'].data,'value',len(mesh.loops)*2,np.int32).reshape(-1,3,2),order[:,:,None],axis=1),
        'parts':get(mesh.attributes['StudioPart'].data,'value',count,np.int32),
        'sources':get(mesh.attributes['StudioSourceFaceID'].data,'value',count,np.int32)}
before=read('mcp-patch-r04-patch.blend')
after=read('mcp-cut-r03-cut.blend')
record=json.loads((CHAR/'reports/mcp/mcp-cut-r03/mcp-results.json').read_text(encoding='utf8'))['cut']
parents=np.array([int(x) for x in record['detail']['affectedParentFaces']],np.int32)
index_before=np.flatnonzero(~np.isin(before['ids'],parents))
sorted_after=np.argsort(after['ids'])
index_after=sorted_after[np.searchsorted(after['ids'][sorted_after],before['ids'][index_before])]
normal_error=np.max(np.abs(before['normals'][index_before]-after['normals'][index_after]),axis=(1,2))
patch_vertices=np.unique(before['tri'][np.isin(before['ids'],parents)])
fan=np.isin(before['tri'][index_before],patch_vertices).any(axis=1)
report={'status':'independent-comparison','unmodifiedFaces':len(index_before),
        'originalVerticesIdentical':bool(np.array_equal(before['verts'],after['verts'][:len(before['verts'])])),
        'persistentIDsIdentical':bool(np.array_equal(before['ids'][index_before],after['ids'][index_after])),
        'trianglesIdentical':bool(np.array_equal(before['tri'][index_before],after['tri'][index_after])),
        'uvIdentical':bool(np.array_equal(before['uv'][index_before],after['uv'][index_after])),
        'partsIdentical':bool(np.array_equal(before['parts'][index_before],after['parts'][index_after])),
        'sourceIDsIdentical':bool(np.array_equal(before['sources'][index_before],after['sources'][index_after])),
        'maxCornerNormalError':float(normal_error.max()),
        'encodedNormalsIdentical':bool(np.array_equal(before['encodedNormals'][index_before],after['encodedNormals'][index_after])),
        'changedNormalsWithinCutVertexFan':bool(np.all(fan[normal_error>1e-6])),
        'maxNormalErrorOutsideCutVertexFan':float(normal_error[~fan].max()),
        'changedNormalFaces':before['ids'][index_before][normal_error>1e-5].tolist()}
report['normalPolicy']='Exact stored INT16_2D values; decoded variation only within cut vertex fan, <=3e-5; outside fan <=1e-6'
report['passed']=all(report[k] for k in ['originalVerticesIdentical','persistentIDsIdentical','trianglesIdentical','uvIdentical','partsIdentical','sourceIDsIdentical','encodedNormalsIdentical','changedNormalsWithinCutVertexFan']) and report['maxCornerNormalError']<=3e-5 and report['maxNormalErrorOutsideCutVertexFan']<=1e-6
out=CHAR/'reports/mcp'/(a.name+'.json')
if out.exists():raise RuntimeError('Evidence already exists')
out.write_text(json.dumps(report,indent=2),encoding='utf8')
print(json.dumps(report))
if not report['passed']:raise RuntimeError('Unmodified region changed')
