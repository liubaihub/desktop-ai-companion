"""Diagnostic colors for geodesic candidates. Real source is never overwritten."""
import bpy, json, argparse,sys
import numpy as np
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]; CHAR=ROOT/'characters/whale-maid-blue/v4'
ap=argparse.ArgumentParser();ap.add_argument('--revision',choices=['initial','raycast'],default='initial');a=ap.parse_args(sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else [])
topology=CHAR/'reports/topology'
target=CHAR/('source/parts-inspection.blend' if a.revision=='initial' else 'source/parts-raycast.blend')
if a.revision=='raycast':topology=topology/'segmentation-raycast'
if target.exists():raise RuntimeError('Diagnostic scene exists')
bpy.ops.wm.open_mainfile(filepath=str(CHAR/'source/character-high.blend'))
labels=np.load(topology/'semantic-candidates.npy')
palette=np.array([(0.10,.35,1,1),(.95,.75,.10,1),(.10,.85,.25,1),(.9,.15,.15,1),(.65,.2,.85,1),(.1,.85,.85,1),(.95,.4,.1,1),(.8,.6,.5,1)],dtype=np.float32)
obj=next(o for o in bpy.context.scene.objects if o.type=='MESH')
if len(labels)!=len(obj.data.vertices):raise RuntimeError('Semantic topology mismatch')
attribute=obj.data.color_attributes.new(name='CandidateParts',type='FLOAT_COLOR',domain='POINT')
attribute.data.foreach_set('color',palette[labels].ravel())
mat=bpy.data.materials.new('Diagnostic candidate IDs - not skin material');mat.use_nodes=True
nodes=mat.node_tree.nodes; nodes.clear()
color=nodes.new('ShaderNodeVertexColor');color.layer_name='CandidateParts'
emit=nodes.new('ShaderNodeEmission');out=nodes.new('ShaderNodeOutputMaterial')
mat.node_tree.links.new(color.outputs['Color'],emit.inputs['Color']);mat.node_tree.links.new(emit.outputs[0],out.inputs['Surface'])
obj.data.materials.clear();obj.data.materials.append(mat)
obj.data.polygons.foreach_set('material_index',np.zeros(len(obj.data.polygons),dtype=np.int32))
bpy.ops.wm.save_as_mainfile(filepath=str(target),compress=False)
(topology/'palette.json').write_text(json.dumps({'status':'diagnostic-only-not-anatomy-verified','sourceUntouched':True,'colors':[{'id':i,'rgba':p.tolist()} for i,p in enumerate(palette)]},indent=2),encoding='utf8')
