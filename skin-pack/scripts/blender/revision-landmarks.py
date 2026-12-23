"""Project inspected image landmarks onto actual source surfaces by ray cast."""
import bpy,json
from mathutils import Vector
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2];CHAR=ROOT/'characters/whale-maid-blue/v4'
output=CHAR/'reports/topology/landmarks-raycast-r2.json'
if output.exists():raise RuntimeError('Landmarks already exist')
bpy.ops.wm.open_mainfile(filepath=str(CHAR/'source/character-high.blend'))
obj=next(o for o in bpy.context.scene.objects if o.type=='MESH');inverse=obj.matrix_world.inverted()
spec={
 'head-hair':[('front',0,1.27),('front',.14,1.28),('front',-.14,1.28),('back',0,1.30),('back',.13,1.10),('back',-.18,1.10),('front',.24,1.00),('front',-.25,1.07),('back',.15,.99),('back',-.20,.99)],
 'torso':[('front',0,1.08),('front',0,.99)],
 'arm-left':[('front',.20,1.06),('front',.235,.88),('front',.26,.70)],
 'arm-right':[('front',-.20,1.06),('front',-.235,.88),('front',-.26,.76)],
 'skirt-bow':[('front',0,.83),('front',.20,.65),('front',-.20,.65),('front',.29,.49),('front',-.29,.49),('front',0,.51),('back',.12,.84),('back',-.12,.84),('back',0,.70),('back',.22,.55),('back',-.22,.55)],
 'tail':[('front',.13,.36),('front',.16,.30)],
 'leg-left':[('front',.065,.38),('front',.065,.21),('front',.065,.03)],
 'leg-right':[('front',-.065,.38),('front',-.065,.21),('front',-.065,.07)]}
records={};missing=[]
for group,points in spec.items():
    records[group]=[]
    for direction,x,z in points:
        origin=Vector((x,-4 if direction=='front' else 4,z));ray=Vector((0,1 if direction=='front' else -1,0))
        local_origin=inverse@origin;local_ray=(inverse.to_3x3()@ray).normalized()
        hit,point,normal,face=obj.ray_cast(local_origin,local_ray)
        if not hit:missing.append([group,direction,x,z]);continue
        actual=obj.matrix_world@point
        records[group].append({'view':direction,'screenWorldXZ':[x,z],'actual':list(actual),'sourcePolygon':int(face)})
output.write_text(json.dumps({'status':'raycast-landmarks-visual-review-pending','groups':records,'missing':missing},indent=2),encoding='utf8')
print(json.dumps({'landmarkCounts':{k:len(v) for k,v in records.items()},'missing':missing}),flush=True)
if missing:raise RuntimeError('Visible landmarks missed surface; inspect before use')
