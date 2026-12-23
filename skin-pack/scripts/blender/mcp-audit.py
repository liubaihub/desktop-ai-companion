"""Independent saved-file reread for MCP edits, under the existing guard."""
import argparse, hashlib, importlib.util, json, sys
from pathlib import Path
import bpy
ROOT=Path(__file__).resolve().parents[2]
ap=argparse.ArgumentParser();ap.add_argument('--input',required=True);ap.add_argument('--name',required=True)
a=ap.parse_args(sys.argv[sys.argv.index('--')+1:])
source_root=ROOT/'characters/whale-maid-blue/v4/source'
source=(source_root/a.input).resolve()
if source.parent!=source_root or source.suffix!='.blend':raise ValueError('Checkpoint basename required')
bpy.ops.wm.open_mainfile(filepath=str(source))
spec=importlib.util.spec_from_file_location('independent_face_core',ROOT/'scripts/blender/face-core.py')
core=importlib.util.module_from_spec(spec);spec.loader.exec_module(core)
obj=core.mesh_object();report=core.audit(obj)
report.update(path=str(source),sha256=hashlib.sha256(source.read_bytes()).hexdigest(),
              attributes=[{'name':att.name,'type':att.data_type,'domain':att.domain,
                           'fields':list(att.data[0].bl_rna.properties.keys()) if len(att.data) else []} for att in obj.data.attributes],
              status='independent-numerical-reread')
out=ROOT/'characters/whale-maid-blue/v4/reports/mcp'/('reread-'+a.name+'.json')
if out.exists():raise ValueError('Existing evidence refused')
out.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
print(json.dumps({'faces':report['faces'],'faceIDsUnique':report['faceIDsUnique'],'out':str(out)},ensure_ascii=False))
