"""Surface-geodesic semantic candidates. Requires multi-view visual review.
Landmarks only seed paths; no coordinate thresholds or color-based rig weights.
Never modifies high source or claims anatomical segmentation acceptance.
"""
import argparse, json
from pathlib import Path
import numpy as np
from scipy.sparse import coo_matrix, save_npz, load_npz
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree
ROOT=Path(__file__).resolve().parents[2]
OUT=ROOT/'characters/whale-maid-blue/v4/reports/topology'
SEEDS={
 'head-hair': [(0,-.09,1.34),(0,.14,1.30),(.25,.03,1.02),(-.25,.03,1.02),(.17,.16,.98),(-.17,.16,.98)],
 'torso': [(0,-.12,1.05),(0,-.14,.96)],
 'arm-left': [(.20,-.01,1.025),(.255,-.02,.89),(.30,-.10,.75)],
 'arm-right': [(-.20,-.01,1.025),(-.255,-.02,.89),(-.30,-.10,.75)],
 'skirt-bow': [(0,-.20,.60),(0,-.20,.4),(0,.24,.43),(.23,.01,.38),(-.23,.01,.38),(0,.16,.85)],
 'tail': [(.23,.24,.25),(.21,.16,.32)],
 'leg-left': [(.06,-.02,.17),(.065,-.06,.035)],
 'leg-right': [(-.06,-.02,.17),(-.065,-.06,.035)]}
ap=argparse.ArgumentParser();ap.add_argument('--stage',choices=['graph','landmarks','group','combine'],required=True);ap.add_argument('--group',choices=list(SEEDS));ap.add_argument('--revision',choices=['initial','raycast'],default='initial');a=ap.parse_args()
BASE=OUT
if a.revision=='raycast':OUT=BASE/'segmentation-raycast';OUT.mkdir(exist_ok=True)
if a.stage=='graph':
    if (OUT/'surface-graph.npz').exists():raise RuntimeError('Existing graph refused')
    original=np.load(OUT/'vertices.npy');mapping=np.load(OUT/'graph-weld-map.npy');edges=mapping[np.load(OUT/'edges.npy')]
    size=int(mapping.max())+1;vertices=np.empty((size,3),dtype=np.float32);vertices[mapping]=original
    edges=np.unique(np.sort(edges,axis=1),axis=0);edges=edges[edges[:,0]!=edges[:,1]]
    lengths=np.linalg.norm(vertices[edges[:,0]]-vertices[edges[:,1]],axis=1)
    graph=coo_matrix((np.concatenate([lengths,lengths]),(np.concatenate([edges[:,0],edges[:,1]]),np.concatenate([edges[:,1],edges[:,0]]))),shape=(size,size)).tocsr()
    save_npz(OUT/'surface-graph.npz',graph);np.save(OUT/'graph-vertices.npy',vertices)
    tree=cKDTree(vertices);records={}
    for group,points in SEEDS.items():
        distance,indices=tree.query(points,k=1)
        records[group]=[{'requested':point,'graphVertex':int(index),'actual':vertices[index].tolist(),'offsetMeters':float(dist)} for point,index,dist in zip(points,indices,distance)]
    (OUT/'segmentation-landmarks.json').write_text(json.dumps({'status':'seed-candidates-not-yet-reviewed','groups':records,'method':'nearest visible-design landmarks then shortest surface paths'},indent=2),encoding='utf8')
    print(json.dumps(records),flush=True)
elif a.stage=='landmarks':
    if a.revision!='raycast':raise RuntimeError('Raycast revision required')
    output=OUT/'segmentation-landmarks.json'
    if output.exists():raise RuntimeError('Existing landmarks refused')
    records=json.loads((BASE/'landmarks-raycast-r2.json').read_text(encoding='utf8'))
    if records['missing']:raise RuntimeError('Missing surface landmarks')
    vertices=np.load(BASE/'graph-vertices.npy');tree=cKDTree(vertices);mapped={}
    for group,points in records['groups'].items():
        distance,indices=tree.query([p['actual'] for p in points])
        mapped[group]=[{**p,'graphVertex':int(index),'offsetMeters':float(dist)} for p,index,dist in zip(points,indices,distance)]
    output.write_text(json.dumps({'groups':mapped,'status':'raycast-seeds-pending-segmentation-review'},indent=2),encoding='utf8')
elif a.stage=='group':
    if not a.group:raise RuntimeError('Group required')
    output=OUT/('distance-'+a.group+'.npy')
    if output.exists():raise RuntimeError('Existing distance result refused')
    records=json.loads((OUT/'segmentation-landmarks.json').read_text(encoding='utf8'))['groups'][a.group]
    graph=load_npz(BASE/'surface-graph.npz')
    distance=dijkstra(graph,directed=True,indices=[r['graphVertex'] for r in records],min_only=True)
    if not np.all(np.isfinite(distance)):raise RuntimeError('Unreachable source regions; cannot silently label')
    np.save(output,distance.astype(np.float32));print(a.group,'computed',flush=True)
else:
    if (OUT/'semantic-candidates.npy').exists():raise RuntimeError('Existing candidates refused')
    names=list(SEEDS);distances=np.stack([np.load(OUT/('distance-'+name+'.npy')) for name in names])
    mapping=np.load(BASE/'graph-weld-map.npy');labels=np.argmin(distances,axis=0)[mapping]
    np.save(OUT/'semantic-candidates.npy',labels.astype(np.uint8))
    triangles=np.load(BASE/'triangles.npy');mixed=np.any(labels[triangles]!=labels[triangles[:,0]][:,None],axis=1)
    report={'status':'semantic-candidates-visual-review-required','method':'multi-source surface geodesic Voronoi','sourceModified':False,'rigWeightsCreated':False,
            'groups':[{'id':i,'name':name,'vertices':int(np.count_nonzero(labels==i))} for i,name in enumerate(names)],'boundaryTriangles':int(np.count_nonzero(mixed)),
            'limitations':'Nearest-path boundaries are candidates only; clothing/hair contacts and attachment points must be reviewed and corrected before topology or weights.'}
    (OUT/'segmentation.json').write_text(json.dumps(report,indent=2),encoding='utf8');print(json.dumps(report),flush=True)
