"""Local, real eyelid and mouth topology repairs on the same facial surface.
Preserves the original iris/sclera surface; lids close over it, without squashing eyes.
Mouth patch has an open aperture, recessed cavity, teeth and tongue.
"""
import bpy, bmesh, math, json, numpy as np
from pathlib import Path
from mathutils import Vector
from mathutils.bvhtree import BVHTree
ROOT=Path(__file__).resolve().parents[2];CHAR=ROOT/'characters/whale-maid-blue/v3'
OUT=CHAR/'reports/face-controls';OUT.mkdir(parents=True,exist_ok=True)
bpy.ops.wm.open_mainfile(filepath=str(CHAR/'source/character-work.blend'))
scene=bpy.context.scene;head=bpy.data.objects['Head'];body=bpy.data.objects['Body']
assert len(body.data.polygons)>10000 and len(head.data.polygons)<50000
semantics=['blinkLeft','blinkRight','mouthOpen','happy','sad','angry','surprised','afraid','confused','shy','proud']
sourceBVH=BVHTree.FromObject(head,bpy.context.evaluated_depsgraph_get())
def surface(x,z,fallback=-.175):
    hit=sourceBVH.ray_cast(Vector((x,-.6,z)),Vector((0,1,0)))
    return hit[0].y if hit[0] else fallback
cx=-.0185;cz=1.227
# Clip an exact small mouth opening in both source meshes. Dark painted lip faces
# may belong to Body after color segmentation; they must not remain behind the aperture.
def clip_polygon(poly,axis,bound,sign,keep_inside):
    result=[]
    for a,b in zip(poly,poly[1:]+poly[:1]):
        da=sign*(a[0][axis]-bound);db=sign*(b[0][axis]-bound)
        ina=(da>=-1e-9) if keep_inside else (da<=1e-9)
        inb=(db>=-1e-9) if keep_inside else (db<=1e-9)
        if ina:result.append(a)
        if ina!=inb:
            t=da/(da-db);result.append((a[0].lerp(b[0],t),a[1].lerp(b[1],t)))
    return result
removedCount=0
for ob in [head,body]:
    bm=bmesh.new();bm.from_mesh(ob.data);uvl=bm.loops.layers.uv.active
    candidates=[]
    for f in bm.faces:
        ps=[v.co for v in f.verts]
        if max(v.y for v in ps)<-.11 and min(v.x for v in ps)<cx+.023 and max(v.x for v in ps)>cx-.023 and min(v.z for v in ps)<cz+.014 and max(v.z for v in ps)>cz-.014:candidates.append(f)
    for f in candidates:
        inner=[(l.vert.co.copy(),l[uvl].uv.copy()) for l in f.loops];outside=[]
        for axis,bound,sign in [(0,cx-.023,1),(0,cx+.023,-1),(2,cz-.014,1),(2,cz+.014,-1)]:
            if not inner:break
            cut=clip_polygon(inner,axis,bound,sign,False)
            if len(cut)>=3:outside.append(cut)
            inner=clip_polygon(inner,axis,bound,sign,True)
        if len(inner)<3:continue
        removedCount+=1;bm.faces.remove(f)
        for poly in outside:
            new=bm.faces.new([bm.verts.new(p[0]) for p in poly])
            for l,p in zip(new.loops,poly):l[uvl].uv=p[1]
    bmesh.ops.remove_doubles(bm,verts=list(bm.verts),dist=1e-7)
    bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces));bm.to_mesh(ob.data);bm.free()
head.shape_key_add(name='Basis')
for name in semantics:head.shape_key_add(name=name)
skin=bpy.data.materials.new('LocalSkin');skin.use_nodes=True
sp=skin.node_tree.nodes.get('Principled BSDF');sp.inputs['Base Color'].default_value=(.985**2.2,.924**2.2,.90**2.2,1);sp.inputs['Roughness'].default_value=.76
def material(name,color):
    m=bpy.data.materials.new(name);m.use_nodes=True;p=m.node_tree.nodes.get('Principled BSDF');p.inputs['Base Color'].default_value=(*color,1);p.inputs['Roughness'].default_value=.75;return m
mats=[skin,material('Lashes',(.006,.011,.022)),material('MouthInside',(.055,.009,.017)),material('Teeth',(.80,.75,.65)),material('Tongue',(.42,.10,.13))]
verts=[];faces=[];materials=[];tags=[]
def vertex(p,tag):verts.append(tuple(p));tags.append(tag);return len(verts)-1
def face(ids,mat=0):faces.append(ids);materials.append(mat)

eyeDefs={'Left':(.030,1.282,.025,.017,.020),'Right':(-.064,1.282,.025,.017,.020)}
def lidcoord(side,kind,t,u,close=0,tilt=0):
    ex,ez,rx,upper,lower=eyeDefs[side]; x=ex+rx*t;arc=math.sqrt(max(0,1-t*t))
    top=ez+upper*arc;bottom=ez-lower*arc;seam=ez-.004*arc
    if kind=='upper':
        outer=top+.002*arc;edge=(top-.001*arc)*(1-close)+seam*close
    else:
        outer=bottom-.002*arc;edge=(bottom+.001*arc)*(1-close)+seam*close
    z=outer*(1-u)+edge*u+tilt*t*arc*u
    yt=surface(x,top,-.165-.25*(x-ex));yb=surface(x,bottom,yt)
    q=max(0,min(1,(z-bottom)/max(top-bottom,.0001)))
    # A rounded lid traverses in front of the eye's surface, then returns.
    y=yt*q+yb*(1-q)-.0012-.0018*arc*math.sin(math.pi*q)
    y=min(y,surface(x,z,y)-.0006)
    return (x,y,z)
for side in eyeDefs:
    for kind in ['upper','lower']:
        start=len(verts);nx=41;nu=7
        for i in range(nx):
            t=-.998+1.996*i/(nx-1)
            for j in range(nu):vertex(lidcoord(side,kind,t,j/(nu-1)),('lid',side,kind,t,j/(nu-1)))
        for i in range(nx-1):
            for j in range(nu-1):
                a=start+i*nu+j;face((a,a+nu,a+nu+1,a+1),0)
        # Real lash strip follows the free edge of the upper lid.
        if kind=='upper':
            start=len(verts)
            for i in range(nx):
                t=-.998+1.996*i/(nx-1)
                for j in range(2):
                    p=Vector(lidcoord(side,kind,t,1));p.y-=.0008;p.z+=(j-.5)*.0016*math.sqrt(max(0,1-t*t))
                    vertex(p,('lash',side,kind,t,j))
            for i in range(nx-1):a=start+i*2;face((a,a+2,a+3,a+1),1)

mouthParams={
 'Basis':(.010,.0008,0,0,0), 'mouthOpen':(.013,.009,-.002,0,0),
 'happy':(.014,.0045,-.0005,.003,0), 'sad':(.0105,.001,0,-.002,0),
 'angry':(.009,.001,0,-.0005,0), 'surprised':(.012,.011,-.002,0,0),
 'afraid':(.014,.006,-.001,-.001,.0008), 'confused':(.011,.001,0,0,.0025),
 'shy':(.012,.001,-.0005,.001,0), 'proud':(.014,.002,0,.001,.002)}
def mouthcoord(theta,u,name='Basis',depth=0):
    w,h,dz,smile,asym=mouthParams.get(name,mouthParams['Basis']);c=math.cos(theta);s=math.sin(theta)
    ix=cx+w*c;iz=cz+dz+h*s+smile*c*c+asym*c
    ox=cx+.040*c;oz=cz+.024*s
    x=ox*(1-u)+ix*u;z=oz*(1-u)+iz*u
    y=surface(x,z,-.172)-.0011+depth
    # Suppress the old tiny lip relief under the new aperture edge.
    if u>.75:y=surface(x,cz+.014,-.174)*(1-u*.3)+surface(x,cz-.014,-.169)*u*.3-.001+depth
    return (x,y,z)
ns=64;nr=8;start=len(verts)
for ring in range(nr):
    u=ring/(nr-1)
    for i in range(ns):
        th=2*math.pi*i/ns;vertex(mouthcoord(th,u),('mouth',th,u,0))
for ring in range(nr-1):
    for i in range(ns):
        a=start+ring*ns+i;b=start+ring*ns+(i+1)%ns;face((a,b,b+ns,a+ns),0)
# Mouth cavity walls and a back surface: no sealed face behind the aperture.
start=len(verts)
for depth in [0,.016]:
    for i in range(ns):
        th=2*math.pi*i/ns;vertex(mouthcoord(th,1,depth=depth),('mouth',th,1,depth))
for i in range(ns):a=start+i;b=start+(i+1)%ns;face((a,b,b+ns,a+ns),2)
back=vertex((cx,-.153,cz),('cavity-center',))
for i in range(ns):face((back,start+ns+i,start+ns+(i+1)%ns),2)
# Small curved teeth and tongue sit inside the cavity and follow the aperture.
for kind,mat,sign in [('teeth',3,1),('tongue',4,-1)]:
    start=len(verts);nx=17
    for i in range(nx):
        t=-.75+1.5*i/(nx-1)
        for row in range(2):
            vertex((cx+.010*t,-.164,cz+sign*.0006),('inside',kind,t,row))
    for i in range(nx-1):a=start+i*2;face((a,a+2,a+3,a+1),mat)
mesh=bpy.data.meshes.new('FacialRepair');mesh.from_pydata(verts,[],faces);mesh.update()
repair=bpy.data.objects.new('FacialRepair',mesh);scene.collection.objects.link(repair)
for m in mats:mesh.materials.append(m)
for p,mi in zip(mesh.polygons,materials):p.material_index=mi;p.use_smooth=True
repair.shape_key_add(name='Basis')
closure={'happy':(.97,.97),'sad':(.20,.20),'angry':(.27,.27),'surprised':(0,0),'afraid':(.08,.08),'confused':(.12,.40),'shy':(.44,.44),'proud':(.42,.18),'blinkLeft':(1,0),'blinkRight':(0,1)}
tilts={'angry':(-.006,.006),'sad':(.003,-.003),'afraid':(.0025,-.0025),'confused':(-.001,.0015),'proud':(.001,-.002)}
for name in semantics:
    key=repair.shape_key_add(name=name)
    for i,tag in enumerate(tags):
        if tag[0] in ['lid','lash']:
            _,side,kind,t,u=tag;si=0 if side=='Left' else 1;cl=closure.get(name,(0,0))[si];tilt=tilts.get(name,(0,0))[si]
            if tag[0]=='lid':p=Vector(lidcoord(side,kind,t,u,cl,tilt))
            else:
                p=Vector(lidcoord(side,kind,t,1,cl,tilt));p.y-=.0008;p.z+=(u-.5)*.0016*math.sqrt(max(0,1-t*t))
            if name=='happy':p.z+=.007*(1-t*t)*(u if tag[0]=='lid' else 1)
            key.data[i].co=p
        elif tag[0]=='mouth':key.data[i].co=mouthcoord(tag[1],tag[2],name,tag[3])
        elif tag[0]=='inside':
            _,kind,t,row=tag;w,h,dz,smile,asym=mouthParams.get(name,mouthParams['Basis']);arc=math.sqrt(1-t*t)
            sign=1 if kind=='teeth' else -1
            z=cz+dz+sign*h*arc+smile*t*t+asym*t
            z-=sign*row*min(h*1.2,.0022)
            key.data[i].co=(cx+w*t,-.164,z)
        elif tag[0]=='cavity-center':
            dz=mouthParams.get(name,mouthParams['Basis'])[2];key.data[i].co=(cx,-.153,cz+dz)
# Local eyebrow and cheek changes on the original face, while iris geometry stays fixed.
for name in semantics:
    k=head.data.shape_keys.key_blocks[name]
    for i,v in enumerate(head.data.vertices):
        p=v.co.copy()
        if p.y>-.12:continue
        if name in tilts:
            for si,(ex,ez,rx,up,dn) in enumerate(eyeDefs.values()):
                influence=math.exp(-((p.x-ex)/.025)**2-((p.z-(ez+.024))/.006)**2)
                p.z+=tilts[name][si]*(p.x-ex)/.025*influence
        if name in ['happy','shy','proud']:
            w=math.exp(-((p.x-cx)/.07)**2-((p.z-1.242)/.023)**2);p.z+=.0008*w
        k.data[i].co=p
bpy.ops.object.select_all(action='DESELECT');head.select_set(True);repair.select_set(True);bpy.context.view_layer.objects.active=head
bpy.ops.object.join();head.data.name='Head'
assert len(head.data.shape_keys.key_blocks)==12
scene.render.resolution_x=720;scene.render.resolution_y=800;scene.cycles.samples=24
cam=scene.camera;cam.location=(-.018,-4,1.28);cam.rotation_euler=(Vector((-.018,-.16,1.28))-cam.location).to_track_quat('-Z','Y').to_euler();cam.data.ortho_scale=.29
def setkeys(values):
    for k in head.data.shape_keys.key_blocks:k.value=values.get(k.name,0)
def render(name,values):
    setkeys(values);scene.render.filepath=str(OUT/(name+'.png'));print('RENDER',name,flush=True);bpy.ops.render.render(write_still=True)
render('neutral',{})
for name in semantics:render(name,{name:1})
for name in ['blinkLeft','blinkRight','mouthOpen','happy']:
    render(name+'-half',{name:.5})
render('both-eyes-closed',{'blinkLeft':1,'blinkRight':1})
render('surprised-mouth-combined',{'surprised':1,'mouthOpen':.5})
setkeys({})
bpy.ops.wm.save_as_mainfile(filepath=str(CHAR/'source/character-face.blend'),compress=False)
stats=[]
base=head.data.shape_keys.key_blocks['Basis']
for k in head.data.shape_keys.key_blocks[1:]:
    dif=[(a.co-b.co).length for a,b in zip(k.data,base.data)]
    stats.append({'name':k.name,'changedVertices':sum(d>1e-6 for d in dif),'maxDisplacementMeters':max(dif)})
(OUT/'construction.json').write_text(json.dumps({'removedSourceMouthFaces':removedCount,'facialVertices':len(head.data.vertices),'facialTrianglesBeforeExport':len(head.data.polygons),'morphs':stats,'method':'Original facial surface and eye appearance retained; added upper/lower eyelid surfaces and lashes, cut original sealed mouth, rebuilt lip region with recessed mouth cavity/teeth/tongue. Morphs share one mesh and vertex order.','status':'candidate-awaiting-visual-review'},indent=2),encoding='utf-8')
print('FACE_CONTROLS_COMPLETE',flush=True)
