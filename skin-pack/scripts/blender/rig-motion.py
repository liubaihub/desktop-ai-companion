"""Create a lightweight articulated rig, region-aware weights and six NLA clips.
This is a reproducible initial rig; visual deformation review is required.
"""
import bpy, math, json, numpy as np
from pathlib import Path
from mathutils import Vector, Quaternion
ROOT=Path(__file__).resolve().parents[2];CHAR=ROOT/'characters/whale-maid-blue/v3';OUT=CHAR/'reports/motion';OUT.mkdir(parents=True,exist_ok=True)
bpy.ops.wm.open_mainfile(filepath=str(CHAR/'source/character-face.blend'))
scene=bpy.context.scene;body=bpy.data.objects['Body'];head=bpy.data.objects['Head']
ad=bpy.data.armatures.new('WhaleRig');rig=bpy.data.objects.new('WhaleRig',ad);scene.collection.objects.link(rig)
bpy.ops.object.select_all(action='DESELECT');rig.select_set(True);bpy.context.view_layer.objects.active=rig;bpy.ops.object.mode_set(mode='EDIT')
spec=[]
def bone(name,a,b,parent=None):
    e=ad.edit_bones.new(name);e.head=a;e.tail=b
    if parent:e.parent=ad.edit_bones[parent]
    spec.append({'name':name,'head':a,'tail':b,'parent':parent})
bone('Root',(0,0,0),(0,0,.15))
bone('Hips',(0,0,.80),(0,0,.90),'Root')
bone('Spine',(0,0,.90),(0,0,1.01),'Hips')
bone('Chest',(0,0,1.01),(0,0,1.12),'Spine')
bone('Neck',(-.018,0,1.12),(-.018,0,1.18),'Chest')
bone('Head',(-.018,0,1.18),(-.018,0,1.39),'Neck')
for side,s in [('Left',1),('Right',-1)]:
    bone('Shoulder'+side,(s*.055,0,1.11),(s*.135,-.01,1.095),'Chest')
    bone('UpperArm'+side,(s*.135,-.01,1.095),(s*.193,-.035,.955),'Shoulder'+side)
    bone('Forearm'+side,(s*.193,-.035,.955),(s*.241,-.060,.822),'UpperArm'+side)
    bone('Hand'+side,(s*.241,-.060,.822),(s*.264,-.068,.757),'Forearm'+side)
    bone('Thigh'+side,(s*.055,0,.80),(s*.055,-.01,.37),'Hips')
    bone('Shin'+side,(s*.055,-.01,.37),(s*.055,-.01,.065),'Thigh'+side)
    bone('Foot'+side,(s*.055,-.01,.065),(s*.055,-.105,.040),'Shin'+side)
    bone('Hair'+side,(s*.10,.09,1.29),(s*.16,.13,.95),'Head')
    bone('Skirt'+side,(s*.09,0,.86),(s*.23,0,.43),'Hips')
bone('HairBack',(-.018,.10,1.31),(-.018,.16,.94),'Head')
bone('SkirtFront',(0,-.08,.86),(0,-.18,.43),'Hips')
bone('SkirtBack',(0,.10,.86),(0,.16,.43),'Hips')
bone('TailBase',(0,.16,.64),(.105,.25,.42),'Hips')
bone('TailTip',(.105,.25,.42),(.27,.30,.17),'TailBase')
bpy.ops.object.mode_set(mode='OBJECT');rig.show_in_front=True;ad.display_type='STICK'
for ob in [body,head]:
    for s in spec:ob.vertex_groups.new(name=s['name'])
    mod=ob.modifiers.new('WhaleRig deformation','ARMATURE');mod.object=rig;ob.parent=rig
head.vertex_groups['Head'].add(list(range(len(head.data.vertices))),1,'REPLACE')
# Sample actual retained UV colors for semantic exclusions (hair vs sleeve, tail vs legs).
me=body.data; uv=np.empty(len(me.loops)*2,np.float32);me.uv_layers.active.data.foreach_get('uv',uv);uv=uv.reshape(-1,2)
vi=np.empty(len(me.loops),np.int32);me.loops.foreach_get('vertex_index',vi)
tx=next(n.image for n in me.materials[0].node_tree.nodes if n.type=='TEX_IMAGE' and n.image.name=='texture_pbr_20250901')
pix=np.empty(tx.size[0]*tx.size[1]*4,np.float32);tx.pixels.foreach_get(pix);pix=pix.reshape(tx.size[1],tx.size[0],4)
lc=pix[np.clip((uv[:,1]*(tx.size[1]-1)).astype(int),0,tx.size[1]-1),np.clip((uv[:,0]*(tx.size[0]-1)).astype(int),0,tx.size[0]-1),:3]
vc=np.zeros((len(me.vertices),3),np.float32);counts=np.zeros(len(me.vertices),np.float32);np.add.at(vc,vi,lc);np.add.at(counts,vi,1);vc/=np.maximum(counts,1)[:,None]
clamp=lambda t:max(0,min(1,t))
regions={}
for v in me.vertices:
    x,y,z=v.co;ax=abs(x);side='Left' if x>0 else 'Right';r,g,b=vc[v.index]
    hair=(z>.94 and z<1.23 and b>r*1.3 and b>.30 and (g>.24 or y>.08) and (y>.025 or ax>.11 or y<-.17))
    tail=(z<.64 and y>.05 and b>r*1.4 and b>.26 and g>.12)
    if z>=1.18:
        weights={'Head':1};region='head'
    elif hair:
        h=clamp((1.21-z)/.27)*.70;hn='HairBack' if ax<.10 and y>.025 else 'Hair'+side
        weights={'Head':1-h,hn:h};region='hair'
    elif tail:
        t=clamp((.43-z)/.20);weights={'TailBase':1-t,'TailTip':t};region='tail'
    elif z<.44:
        if z<.10:weights={'Foot'+side:1}
        else:
            t=clamp((.40-z)/.05);weights={'Thigh'+side:1-t,'Shin'+side:t}
        region='leg'
    elif .735<z<1.16 and ax>(.118+max(0,1.10-z)*.24) and not (y>.045 and z>1.01):
        if z<.838:
            t=clamp((.84-z)/.035);weights={'Forearm'+side:1-t,'Hand'+side:t}
        elif z<1.00:
            t=clamp((1.005-z)/.085);weights={'UpperArm'+side:1-t,'Forearm'+side:t}
        else:
            t=clamp((ax-.125)/.055);weights={'Chest':1-t,'UpperArm'+side:t}
        region='arm'
    elif z<.85:
        s=clamp((.85-z)/.38)*.55
        skirt='Skirt'+side if ax>.14 else ('SkirtFront' if y<0 else 'SkirtBack')
        weights={'Hips':1-s,skirt:s};region='skirt'
    elif z<.99:
        t=clamp((z-.85)/.14);weights={'Hips':1-t,'Spine':t};region='torso'
    elif z<1.12:
        t=clamp((z-.99)/.07);weights={'Spine':1-t,'Chest':t};region='torso'
    else:
        t=clamp((z-1.12)/.06);weights={'Neck':1-t,'Head':t};region='neck'
    for name,w in weights.items():
        if w>1e-6:body.vertex_groups[name].add([v.index],w,'REPLACE')
    regions[region]=regions.get(region,0)+1
for pb in rig.pose.bones:pb.rotation_mode='QUATERNION'
def rotate(name,axis,degrees):
    pb=rig.pose.bones[name];q=pb.bone.matrix_local.to_quaternion();pb.rotation_quaternion=q.inverted()@Quaternion(Vector(axis),math.radians(degrees))@q
animations=['idle','wave','listening','thinking','speaking','sleeping'];fps=24;scene.render.fps=fps
rig.animation_data_create();head.data.shape_keys.animation_data_create()
durations={};snapshots={}
def reset():
    for p in rig.pose.bones:p.rotation_quaternion=Quaternion();p.location=(0,0,0);p.scale=(1,1,1)
    for k in head.data.shape_keys.key_blocks:k.value=0
for name in animations:
    end=96 if name in ['idle','sleeping'] else 72;durations[name]=end/fps
    act=bpy.data.actions.new(name);rig.animation_data.action=act
    fa=bpy.data.actions.new('face-'+name);head.data.shape_keys.animation_data.action=fa
    frames=list(range(0,end+1,6));
    for f in frames:
        reset();t=f/end;env=math.sin(math.pi*t)**2;s=math.sin(2*math.pi*t)
        rig.pose.bones['Chest'].scale.y=1+.008*(1-math.cos(2*math.pi*t))/2
        rotate('Head',(1,0,0),1.3*s);rotate('TailBase',(0,0,1),2*s);rotate('TailTip',(0,0,1),-3*s)
        rotate('HairLeft',(1,0,0),1.0*s);rotate('HairRight',(1,0,0),-.8*s);rotate('HairBack',(1,0,0),.7*s)
        rotate('SkirtLeft',(0,1,0),.4*s);rotate('SkirtRight',(0,1,0),-.4*s)
        if name=='wave':
            rotate('UpperArmLeft',(0,1,0),-52*env);rotate('ForearmLeft',(0,1,0),-78*env)
            rotate('HandLeft',(1,0,0),15*math.sin(6*math.pi*t)*env);rotate('Head',(0,1,0),-3*env)
            head.data.shape_keys.key_blocks['happy'].value=.35*env
        elif name=='listening':
            rotate('Head',(0,1,0),7*env);rotate('Head',(0,0,1),-5*env)
            head.data.shape_keys.key_blocks['confused'].value=.20*env
        elif name=='thinking':
            rotate('Head',(0,1,0),-5*env);rotate('UpperArmRight',(0,1,0),12*env);rotate('ForearmRight',(0,1,0),45*env)
            head.data.shape_keys.key_blocks['confused'].value=.5*env
        elif name=='speaking':
            rotate('Head',(1,0,0),2.5*math.sin(4*math.pi*t)*env)
            rotate('UpperArmLeft',(0,1,0),-8*env);rotate('ForearmLeft',(0,1,0),-12*env)
            head.data.shape_keys.key_blocks['mouthOpen'].value=.6*(.5+.5*math.sin(12*math.pi*t))*env
        elif name=='sleeping':
            rotate('Head',(1,0,0),10*env)
            head.data.shape_keys.key_blocks['blinkLeft'].value=env;head.data.shape_keys.key_blocks['blinkRight'].value=env
        if name=='idle':
            blink=max(0,1-abs(f-54)/6)
            head.data.shape_keys.key_blocks['blinkLeft'].value=blink;head.data.shape_keys.key_blocks['blinkRight'].value=blink
        for p in rig.pose.bones:
            p.keyframe_insert(data_path='rotation_quaternion',frame=f);p.keyframe_insert(data_path='scale',frame=f)
        for k in head.data.shape_keys.key_blocks[1:]:k.keyframe_insert(data_path='value',frame=f)
    for owner,a in [(rig,act),(head.data.shape_keys,fa)]:
        track=owner.animation_data.nla_tracks.new();track.name=name
        strip=track.strips.new(name,0,a);strip.action_frame_start=0;strip.action_frame_end=end
        track.mute=True
    rig.animation_data.action=None;head.data.shape_keys.animation_data.action=None
def activate(name):
    for owner in [rig,head.data.shape_keys]:
        for tr in owner.animation_data.nla_tracks:tr.mute=tr.name!=name
scene.cycles.samples=24;scene.render.resolution_x=800;scene.render.resolution_y=1000
cam=scene.camera
def camera(front=True):
    cam.location=(0,-4,.85) if front else (2.8,-3,.85);cam.rotation_euler=(Vector((0,0,.78))-cam.location).to_track_quat('-Z','Y').to_euler();cam.data.ortho_scale=1.82
camera()
for name in animations:
    activate(name)
    for i,t in enumerate([0,.25,.5,.75,1]):
        scene.frame_set(round(t*durations[name]*fps));scene.render.filepath=str(OUT/('%s-%02d.png'%(name,i)));print('RENDER',name,i,flush=True);bpy.ops.render.render(write_still=True)
        dg=bpy.context.evaluated_depsgraph_get();ev=body.evaluated_get(dg);a=np.array([v.co[:] for v in ev.data.vertices]);snapshots[name+str(i)]={'min':a.min(0).tolist(),'max':a.max(0).tolist()}
    if name in ['wave','thinking']:
        camera(False);scene.frame_set(round(.5*durations[name]*fps));scene.render.filepath=str(OUT/(name+'-oblique.png'));bpy.ops.render.render(write_still=True);camera()
for owner in [rig,head.data.shape_keys]:
    for tr in owner.animation_data.nla_tracks:tr.mute=True
reset();scene.frame_set(0);scene.frame_start=0;scene.frame_end=96
bpy.ops.wm.save_as_mainfile(filepath=str(CHAR/'source/character-rig.blend'),compress=False)
(OUT/'construction.json').write_text(json.dumps({'bones':spec,'regionWeightCounts':regions,'animations':durations,'snapshots':snapshots,'status':'candidate-awaiting-visual-deformation-review','weightMethod':'UV-color assisted regions with smooth joint transitions; head/hair/garment exclusions, not unrestricted nearest-bone assignment'},indent=2),encoding='utf-8')
print('RIG_MOTION_COMPLETE',flush=True)
