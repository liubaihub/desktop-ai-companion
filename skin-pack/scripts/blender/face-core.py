"""Structured face operations; loaded only by the reviewed session bootstrap.

No arbitrary filenames, code strings or replacement geometry. Picking uses the
saved offscreen camera and rejects stale geometry and evaluated modifiers.
"""
import hashlib, json, uuid, traceback
from pathlib import Path
import bpy, bmesh
import numpy as np
from mathutils import Matrix, Vector

ROOT=Path(__file__).resolve().parents[2]
CHAR=ROOT/'characters/whale-maid-blue/v4'
OUT=CHAR/'reports/face-workbench/mcp'
OUT.mkdir(parents=True,exist_ok=True)
captures={}
operations={}
bridge=None

def mesh_object():
    objects=[o for o in bpy.context.scene.objects if o.type=='MESH']
    if len(objects)!=1:raise RuntimeError('Exactly one source mesh required')
    obj=objects[0]
    if obj.mode!='OBJECT' or obj.modifiers:raise RuntimeError('Unmodified object-mode source required')
    return obj

def values(collection,key,count,dtype=np.int32):
    result=np.empty(count,dtype);collection.foreach_get(key,result);return result

def face_attr(mesh,name):
    return values(mesh.attributes[name].data,'value',len(mesh.polygons))

def audit(obj):
    mesh=obj.data;h=hashlib.sha256()
    for collection,key,count,dtype in [(mesh.vertices,'co',len(mesh.vertices)*3,np.float32),
        (mesh.loops,'vertex_index',len(mesh.loops),np.int32),(mesh.polygons,'loop_total',len(mesh.polygons),np.int32)]:
        h.update(values(collection,key,count,dtype).tobytes())
    ids=face_attr(mesh,'StudioFaceID')
    selected=values(mesh.polygons,'select',len(mesh.polygons),np.bool_)
    parts=face_attr(mesh,'StudioPart')
    return {'object':obj.name,'vertices':len(mesh.vertices),'faces':len(mesh.polygons),
        'geometrySha256':h.hexdigest(),'faceIDsUnique':len(np.unique(ids))==len(ids),
        'identitySha256':hashlib.sha256(ids.tobytes()+face_attr(mesh,'StudioSourceFaceID').tobytes()).hexdigest(),
        'selectedFaceIDs':ids[selected].tolist(),'selectedCount':int(selected.sum()),
        'partCounts':{str(int(k)):int(n) for k,n in zip(*np.unique(parts,return_counts=True))},
        'barrierEdgeCount':int(np.count_nonzero(values(mesh.attributes['StudioBarrier'].data,'value',len(mesh.edges)))),
        'uv':[{'name':l.name,'sha256':hashlib.sha256(values(l.data,'uv',len(mesh.loops)*2,np.float32).tobytes()).hexdigest()} for l in mesh.uv_layers],
        'packedImages':[{'name':i.name,'sha256':hashlib.sha256(i.packed_file.data).hexdigest()} for i in bpy.data.images if i.packed_file],
        'materials':[m.name for m in mesh.materials]}

def run(request):
    opid=request['operationId']
    if not isinstance(opid,str) or len(opid)>100:raise ValueError('Operation ID required')
    fingerprint=json.dumps(request,sort_keys=True)
    if opid in operations:
        old,answer=operations[opid]
        if old!=fingerprint:raise ValueError('Operation ID already used for different arguments')
        return dict(answer,replayed=True)
    obj=mesh_object();mesh=obj.data;before=audit(obj)
    action=request['action']
    if action not in ('inspect','capture') and 'revision' not in request:
        raise ValueError('Explicit geometry revision required for face operations')
    if request.get('revision',before['geometrySha256'])!=before['geometrySha256']:
        raise ValueError('Stale geometry revision')
    detail={}
    if action=='inspect':pass
    elif action=='capture':
        area=next(a for a in bpy.context.screen.areas if a.type=='VIEW_3D')
        space=area.spaces.active
        space.region_3d.view_location=Vector(request['center'])
        distance=float(request.get('distance',.15))
        if not .04<=distance<=4:raise ValueError('Capture distance out of range')
        space.region_3d.view_distance=distance
        space.region_3d.update()
        area.tag_redraw()
        token=uuid.uuid4().hex
        result=bridge.get_viewport_screenshot(max_size=1000,filepath=str(OUT/(token+'.png')))
        if result.get('method')!='offscreen' or not result.get('view'):
            raise RuntimeError('Calibrated offscreen capture required')
        result.update(captureId=token,revision=before['geometrySha256'],identity=before['identitySha256'],object=obj.name,
                      objectMatrix=[list(r) for r in obj.matrix_world])
        captures[token]=result
        (OUT/(token+'.json')).write_text(json.dumps(result,indent=2),encoding='utf8')
        detail=result
    elif action=='pick':
        capture=captures[request['captureId']]
        if capture['revision']!=before['geometrySha256'] or capture['identity']!=before['identitySha256'] or capture['object']!=obj.name or capture['objectMatrix']!=[list(r) for r in obj.matrix_world]:
            raise ValueError('Stale capture')
        x,y=float(request['x']),float(request['y'])
        if not 0<=x<=1 or not 0<=y<=1:raise ValueError('Normalized image coordinates required')
        view=capture['view'];inverse=(Matrix(view['window_matrix'])@Matrix(view['view_matrix'])).inverted()
        near=inverse@Vector((2*x-1,1-2*y,-1,1));far=inverse@Vector((2*x-1,1-2*y,1,1))
        origin=Vector(near[:3])/near.w;endpoint=Vector(far[:3])/far.w
        local=obj.matrix_world.inverted();p=local@origin;q=local@endpoint
        hit,point,normal,index=obj.ray_cast(p,(q-p).normalized(),distance=(q-p).length)
        if not hit:raise ValueError('No visible surface at image position')
        if mesh.polygons[index].hide:raise ValueError('Hidden face')
        if normal.dot((q-p).normalized())>=0:raise ValueError('Back-facing surface')
        chosen=np.zeros(len(mesh.polygons),np.bool_);chosen[index]=True
        mesh.polygons.foreach_set('select',chosen)
        bpy.context.scene['StudioPickCapture']=request['captureId']
        detail={'faceID':int(face_attr(mesh,'StudioFaceID')[index]),'sourceFaceID':int(face_attr(mesh,'StudioSourceFaceID')[index]),
                'hitWorld':list(obj.matrix_world@point),'captureId':request['captureId']}
    elif action in ('barrier','grow','assign'):
        selected=values(mesh.polygons,'select',len(mesh.polygons),np.bool_)
        if not 1<=int(selected.sum())<=100:raise ValueError('Operations require 1..100 selected faces')
        hidden=values(mesh.polygons,'hide',len(mesh.polygons),np.bool_)
        if np.any(selected&hidden):raise ValueError('Hidden selection refused')
        if any(p.loop_total!=3 for p in mesh.polygons):raise ValueError('Triangular source required')
        edges=values(mesh.loops,'edge_index',len(mesh.loops)).reshape(-1,3)
        barrier=values(mesh.attributes['StudioBarrier'].data,'value',len(mesh.edges))
        if action=='barrier':
            counts=np.bincount(edges[selected].ravel(),minlength=len(mesh.edges))
            boundary=np.flatnonzero(counts==1);barrier[boundary]=1 if request.get('enabled',True) else 0
            mesh.attributes['StudioBarrier'].data.foreach_set('value',barrier)
            detail={'markedEdges':len(boundary)}
        elif action=='grow':
            crossing=np.unique(edges[selected]);crossing=crossing[barrier[crossing]==0]
            grown=selected | (np.isin(edges,crossing).any(axis=1)&~hidden)
            # Adjacency alone can reach the hidden back of clothing or hair.
            capture=captures[bpy.context.scene['StudioPickCapture']]
            if capture['revision']!=before['geometrySha256'] or capture['identity']!=before['identitySha256']:
                raise ValueError('Fresh calibrated capture required for growth')
            view=capture['view'];projection=Matrix(view['window_matrix'])@Matrix(view['view_matrix'])
            inverse=projection.inverted();local=obj.matrix_world.inverted()
            for index in np.flatnonzero(grown & ~selected):
                polygon=mesh.polygons[int(index)]
                center=sum((mesh.vertices[i].co for i in polygon.vertices),Vector())/3
                world=obj.matrix_world@center
                projected=projection@Vector((*world,1));ndc=projected/projected.w
                visible=all(-1<=ndc[i]<=1 for i in range(3))
                if visible:
                    near=inverse@Vector((ndc.x,ndc.y,-1,1));far=inverse@Vector((ndc.x,ndc.y,1,1))
                    p=local@(Vector(near[:3])/near.w);q=local@(Vector(far[:3])/far.w)
                    hit,point,normal,face=obj.ray_cast(p,(q-p).normalized(),distance=(q-p).length)
                    visible=hit and face==int(index) and normal.dot((q-p).normalized())<0
                if not visible:grown[index]=False
            if int(grown.sum())>100:raise ValueError('One-ring growth exceeds patch limit')
            mesh.polygons.foreach_set('select',grown)
            detail={'addedFaces':int(grown.sum()-selected.sum())}
        else:
            part=int(request['part'])
            if not -1<=part<=9:raise ValueError('Unknown part')
            parts=face_attr(mesh,'StudioPart');parts[selected]=part
            mesh.attributes['StudioPart'].data.foreach_set('value',parts)
            detail={'assignedFaces':int(selected.sum()),'part':part,'semanticAcceptance':'pending-visual-review'}
    elif action=='cut':
        bm=bmesh.new()
        try:
            bm.from_mesh(mesh)
            parent=bm.faces.layers.int.get('StudioParentFaceID')
            if parent is None:
                parent=bm.faces.layers.int.new('StudioParentFaceID')
            # Adding a custom-data layer can invalidate earlier BMFace wrappers.
            for f in bm.faces:f[parent]=-1
            chosen=[f for f in bm.faces if f.select and not f.hide]
            if not 1<=len(chosen)<=10:raise ValueError('Cut requires 1..10 visible faces')
            edges={e for f in chosen for e in f.edges}
            affected={f for e in edges for f in e.link_faces}
            ids=bm.faces.layers.int['StudioFaceID']
            source=bm.faces.layers.int['StudioSourceFaceID']
            uv=bm.loops.layers.uv.active
            if uv is None:raise ValueError('UV layer required')
            parents={}
            for f in affected:
                if len(f.verts)!=3:raise ValueError('Triangular patch required')
                f[parent]=f[ids]
                parents[f[ids]]={'sourceFaceID':f[source],
                    'coords':[list(v.co) for v in f.verts],
                    'uv':[list(loop[uv].uv) for loop in f.loops]}
            bmesh.ops.subdivide_edges(bm,edges=list(edges),cuts=1,use_grid_fill=True)
            patch=[f for f in bm.faces if f[parent] in parents]
            bmesh.ops.triangulate(bm,faces=[f for f in patch if len(f.verts)>3])
            patch=[f for f in bm.faces if f[parent] in parents]
            next_id=max(int(bpy.context.scene.get('StudioNextFaceID',0)),max(f[ids] for f in bm.faces)+1)
            used=set();area_by_parent={};max_uv_error=0.;max_surface_error=0.
            lineage=[]
            for f in patch:
                pid=f[parent];old=parents[pid]
                if pid in used:f[ids]=next_id;next_id+=1
                else:f[ids]=pid;used.add(pid)
                if f[source]!=old['sourceFaceID']:raise RuntimeError('Source lineage interpolation mismatch')
                points=np.array(old['coords'],dtype=np.float64)
                tex=np.array(old['uv'],dtype=np.float64)
                basis=(points[1:]-points[0]).T
                for loop in f.loops:
                    point=np.array(loop.vert.co,dtype=np.float64)
                    weights=np.linalg.lstsq(basis,point-points[0],rcond=None)[0]
                    residual=np.linalg.norm(points[0]+basis@weights-point)
                    expected=tex[0]+weights@(tex[1:]-tex[0])
                    error=float(np.max(np.abs(expected-np.array(loop[uv].uv))))
                    max_uv_error=max(max_uv_error,error);max_surface_error=max(max_surface_error,float(residual))
                    if residual>1e-7 or min(*weights,1-weights.sum()) < -1e-4 or error>2e-5:
                        raise RuntimeError('Cut vertex or UV escaped its parent triangle')
                coords=np.array([v.co for v in f.verts],dtype=np.float64)
                area_by_parent[pid]=area_by_parent.get(pid,0.)+.5*np.linalg.norm(np.cross(coords[1]-coords[0],coords[2]-coords[0]))
                lineage.append({'faceID':f[ids],'parentFaceID':pid,'sourceFaceID':f[source]})
            for pid,old in parents.items():
                p=np.array(old['coords'],dtype=np.float64)
                old_area=.5*np.linalg.norm(np.cross(p[1]-p[0],p[2]-p[0]))
                if abs(area_by_parent.get(pid,0)-old_area)>max(1e-10,old_area*1e-4):
                    raise RuntimeError('Cut did not conserve parent area')
            new_ids=[f[ids] for f in bm.faces]
            if len(set(new_ids))!=len(new_ids):raise RuntimeError('Duplicate face IDs after cut')
            bm.to_mesh(mesh)
            bpy.context.scene['StudioNextFaceID']=next_id
            detail={'affectedParentFaces':parents,'lineage':lineage,
                    'maxUvInterpolationError':max_uv_error,'maxSurfaceError':max_surface_error,
                    'surfaceAreaConserved':True,'cutSelectedFaces':len(chosen)}
        finally:bm.free()
    elif action=='checkpoint':
        name=request['name']
        if not isinstance(name,str) or not name.replace('-','').isalnum() or not name.startswith('mcp-'):raise ValueError('MCP checkpoint name required')
        target=CHAR/'source'/(name+'.blend')
        if target.exists():raise ValueError('Existing checkpoint refused')
        bpy.ops.wm.save_as_mainfile(filepath=str(target),compress=False)
        detail={'path':str(target),'sha256':hashlib.sha256(target.read_bytes()).hexdigest()}
    else:raise ValueError('Unknown structured action')
    # Selection and custom face/edge labels do not change geometry. Rebuilding
    # the million-face viewport after every read or label needlessly heats CPU.
    if action=='cut':mesh.update()
    after=before if action in ('inspect','capture','checkpoint') else audit(obj)
    result={'operationId':opid,'action':action,'before':before,'after':after,'detail':detail}
    operations[opid]=(fingerprint,result)
    with (OUT/'operations.jsonl').open('a',encoding='utf8') as f:f.write(json.dumps(result,ensure_ascii=False)+'\n')
    return result

class STUDIO_OT_face_command(bpy.types.Operator):
    bl_idname='studio.face_command'
    bl_label='Structured face operation'
    payload:bpy.props.StringProperty()
    def execute(self,context):
        try:
            result=run(json.loads(self.payload))
            context.scene['StudioMCPResult']=json.dumps(result,ensure_ascii=False)
            return {'FINISHED'}
        except Exception as e:
            error={'error':str(e),'traceback':traceback.format_exc()}
            context.scene['StudioMCPResult']=json.dumps(error)
            with (OUT/'operation-errors.jsonl').open('a',encoding='utf8') as f:f.write(json.dumps(error)+'\n')
            self.report({'WARNING'},str(e))
            return {'CANCELLED'}

def register(server):
    global bridge
    bridge=server
    bpy.utils.register_class(STUDIO_OT_face_command)
