'use strict';
const fs = require('node:fs');
const path = require('node:path');
const MAX_VRM_BYTES = 64 * 1024 * 1024;
const BONE_NAMES = ['hips', 'spine', 'head', 'leftUpperArm', 'rightUpperArm', 'leftUpperLeg', 'rightUpperLeg'];
const V0_EXPRESSIONS = { joy: 'happy', sorrow: 'sad', fun: 'relaxed', a: 'aa', i: 'ih', u: 'ou', e: 'ee', o: 'oh', lookup: 'lookUp', lookdown: 'lookDown', lookleft: 'lookLeft', lookright: 'lookRight', blink_l: 'blinkLeft', blink_r: 'blinkRight' };

/** Inspect real GLB bytes; reject renamed static GLBs and external resource requests. */
function inspectVrmBuffer(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length > MAX_VRM_BYTES) throw new Error('VRM 超过 64 MiB，请使用适合桌面运行的模型');
  if (buffer.length < 20 || buffer.readUInt32LE(0) !== 0x46546c67 || buffer.readUInt32LE(4) !== 2) throw new Error('不是有效的二进制 VRM（GLB 2.0）');
  if (buffer.readUInt32LE(8) !== buffer.length) throw new Error('模型文件不完整：GLB 长度不匹配');
  let json = null;
  let hasBinary = false;
  for (let offset = 12; offset < buffer.length;) {
    if (offset + 8 > buffer.length) throw new Error('模型块头不完整');
    const length = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    const end = offset + 8 + length;
    if (length % 4 || end > buffer.length) throw new Error('模型块长度无效');
    if (type === 0x4e4f534a) {
      if (json || offset !== 12) throw new Error('模型 JSON 块顺序无效');
      json = JSON.parse(buffer.subarray(offset + 8, end).toString('utf8').replace(/\0+$/, '').trim());
    }
    if (type === 0x004e4942) hasBinary = length > 0;
    offset = end;
  }
  if (!json || !hasBinary || json.asset?.version !== '2.0') throw new Error('模型缺少 glTF 2.0 几何数据');
  const vrm1 = json.extensions?.VRMC_vrm;
  const vrm0 = json.extensions?.VRM;
  const vrm = vrm1 || vrm0;
  if (!vrm) throw new Error('文件没有 VRM 数据；静态 GLB 改名无法获得骨骼或表情');
  if (!Array.isArray(json.meshes) || !json.meshes.some((m) => m.primitives?.some((p) => json.accessors?.[p.attributes?.POSITION]?.count > 0))) throw new Error('模型没有可显示的网格');
  for (const resource of [...(json.buffers || []), ...(json.images || [])]) {
    if (resource.uri && !/^data:/i.test(resource.uri)) throw new Error('请导出内嵌贴图和几何的单文件 VRM，不接受外部资源引用');
  }
  const boneMap = vrm1 ? vrm1.humanoid?.humanBones : Object.fromEntries((vrm0.humanoid?.humanBones || []).map((b) => [b.bone, b]));
  const missingBones = BONE_NAMES.filter((name) => !Number.isInteger(boneMap?.[name]?.node) || !json.nodes?.[boneMap[name].node]);
  if (missingBones.length) throw new Error(`人形骨骼不完整：${missingBones.join('、')}`);
  const expressionNames = vrm1
    ? Object.keys({ ...vrm1.expressions?.preset, ...vrm1.expressions?.custom })
    : (vrm0.blendShapeMaster?.blendShapeGroups || []).map((g) => V0_EXPRESSIONS[g.presetName] || (g.presetName === 'unknown' ? g.name : g.presetName) || g.name).filter(Boolean);
  const triangles = json.meshes.reduce((sum, mesh) => sum + (mesh.primitives || []).reduce((n, p) => n + ((p.mode ?? 4) === 4 ? Math.floor((json.accessors?.[p.indices]?.count || json.accessors?.[p.attributes?.POSITION]?.count || 0) / 3) : 0), 0), 0);
  const meta = vrm.meta || {};
  return {
    format: 'vrm', version: vrm1 ? '1.0' : '0.x', bytes: buffer.length, triangles,
    title: String(meta.name || meta.title || 'VRM 角色').slice(0, 120),
    authors: vrm1 ? (meta.authors || []).map(String).slice(0, 10) : [String(meta.author || '')].filter(Boolean),
    expressions: [...new Set(expressionNames)], bones: Object.keys(boneMap || {}),
    license: vrm1 ? { url: meta.licenseUrl || '', redistribution: meta.allowRedistribution === true, modification: meta.modification || '' } : { url: meta.otherLicenseUrl || '', name: meta.licenseName || '' },
    warnings: [triangles > 150000 ? '模型面数较高，建议降低帧率或使用较轻模型' : '', !expressionNames.includes('blink') ? '未声明双眼眨眼，实际效果依模型能力降级' : '', !expressionNames.includes('aa') ? '未声明 aa 嘴型，说话时可能无法开口' : ''].filter(Boolean),
  };
}
function inspectVrmFile(filename) {
  const stat = fs.statSync(filename);
  if (!stat.isFile() || stat.size > MAX_VRM_BYTES) throw new Error('VRM 必须是小于 64 MiB 的文件');
  return inspectVrmBuffer(fs.readFileSync(filename));
}
function importVrmFile(filename, root) {
  if (path.extname(filename).toLowerCase() !== '.vrm') throw new Error('请选择 .vrm 文件');
  const info = inspectVrmFile(filename);
  fs.mkdirSync(root, { recursive: true });
  const stem = path.basename(filename, path.extname(filename)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'avatar';
  let name = stem;
  for (let i = 2; fs.existsSync(path.join(root, name)); i++) name = `${stem}-${i}`;
  const destination = path.join(root, name);
  fs.mkdirSync(destination);
  try { fs.copyFileSync(filename, path.join(destination, 'character.vrm'), fs.constants.COPYFILE_EXCL); }
  catch (err) { fs.rmdirSync(destination); throw err; }
  return { id: `imported/${name}`, info };
}
module.exports = { MAX_VRM_BYTES, inspectVrmBuffer, inspectVrmFile, importVrmFile };
