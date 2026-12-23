"""Graph-only seam welding, never changes source geometry or assigns rig weights."""
import json
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
OUT=ROOT/'characters/whale-maid-blue/v4/reports/topology'
if (OUT/'connectivity.json').exists(): raise RuntimeError('Existing analysis refused')
vertices=np.load(OUT/'vertices.npy'); edges=np.load(OUT/'edges.npy'); triangles=np.load(OUT/'triangles.npy')

def analyze(name, map_indices, node_count):
    e=map_indices[edges] if map_indices is not None else edges
    graph=coo_matrix((np.ones(len(e),dtype=np.bool_),(e[:,0],e[:,1])),shape=(node_count,node_count)).tocsr()
    count,labels=connected_components(graph,directed=False)
    vertex_labels=labels[map_indices] if map_indices is not None else labels
    np.save(OUT/(name+'-labels.npy'),vertex_labels)
    sizes=np.bincount(vertex_labels,minlength=count)
    mins=np.full((count,3),np.inf); maxs=np.full((count,3),-np.inf)
    for axis in range(3):
        np.minimum.at(mins[:,axis],vertex_labels,vertices[:,axis]); np.maximum.at(maxs[:,axis],vertex_labels,vertices[:,axis])
    records=[{'id':int(i),'vertices':int(sizes[i]),'fraction':round(float(sizes[i]/len(vertices)),6),'min':mins[i].tolist(),'max':maxs[i].tolist()} for i in np.argsort(sizes)[::-1] if sizes[i]>=50]
    return {'components':int(count),'componentsAtLeast50Vertices':records,'tinyComponents':int(np.count_nonzero(sizes<50))}

raw=analyze('raw',None,len(vertices))
quantized=np.rint(vertices/1e-6).astype(np.int64)
unique,map_indices=np.unique(quantized,axis=0,return_inverse=True)
welded=analyze('seam-welded',map_indices,len(unique))
np.save(OUT/'graph-weld-map.npy',map_indices)
report={'status':'connectivity-analyzed-semantic-separation-pending','sourceModified':False,'graphOnlyWeldToleranceMeters':1e-6,'raw':raw,'seamWelded':welded,
        'warning':'Graph labels are connected regions, not anatomical parts or final rig weights.'}
(OUT/'connectivity.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
print(json.dumps({'rawComponents':raw['components'],'weldedComponents':welded['components'],'largestWelded':welded['componentsAtLeast50Vertices'][:10]},ensure_ascii=False),flush=True)
