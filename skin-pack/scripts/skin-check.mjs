import fs from 'node:fs';
import path from 'node:path';
import { inside, EXPRESSIONS, ANIMATIONS } from './common.mjs';

export function inspectGlb(file) {
  const size = fs.statSync(file).size;
  if (size > 200 * 1024 * 1024) throw new Error('GLB 超过 200 MiB；请先优化或明确调整检查预算');
  const b = fs.readFileSync(file);
  if (b.length < 20 || b.readUInt32LE(0) !== 0x46546c67 || b.readUInt32LE(4) !== 2 || b.readUInt32LE(8) !== b.length) throw new Error('无效 GLB 2.0 文件头或长度');
  const chunks = [];
  for (let at = 12; at < b.length;) {
    if (at + 8 > b.length) throw new Error('GLB chunk 头不完整');
    const len = b.readUInt32LE(at), type = b.readUInt32LE(at + 4);
    if (len % 4 || at + 8 + len > b.length) throw new Error('GLB chunk 长度错误');
    chunks.push({ type, data: b.subarray(at + 8, at + 8 + len) });
    at += 8 + len;
  }
  if (chunks[0]?.type !== 0x4e4f534a || chunks.filter((x) => x.type === 0x4e4f534a).length !== 1) throw new Error('缺少唯一的首个 JSON chunk');
  const j = JSON.parse(chunks[0].data.toString('utf8').trim());
  if (j.asset?.version !== '2.0' || !Array.isArray(j.meshes) || !j.meshes.length || !Array.isArray(j.nodes) || !j.nodes.length) throw new Error('缺少 glTF 2.0 资产信息、网格或节点');
  if (!j.scenes?.length || !j.scenes.some((s) => s.nodes?.length)) throw new Error('缺少可展示场景');
  const validIndex = (arr, i) => Number.isInteger(i) && i >= 0 && i < (arr?.length || 0);
  const bin = chunks.find((x) => x.type === 0x004e4942)?.data;
  for (const buf of j.buffers || []) {
    if (buf.uri && !buf.uri.startsWith('data:')) throw new Error('本工程要求 GLB 内嵌资源，不允许外部 buffer');
    if (!buf.uri && (!bin || !Number.isInteger(buf.byteLength) || buf.byteLength > bin.length)) throw new Error('BIN 数据缺失或长度不符');
  }
  for (const img of j.images || []) {
    if (img.uri && !img.uri.startsWith('data:')) throw new Error('本工程要求内嵌贴图，不允许外部 image URI');
    if (!img.uri && !validIndex(j.bufferViews, img.bufferView)) throw new Error('图片 bufferView 引用无效');
  }
  for (const view of j.bufferViews || []) {
    if (!validIndex(j.buffers, view.buffer) || !Number.isInteger(view.byteLength) || view.byteLength < 1 || (view.byteOffset || 0) < 0 || (view.byteOffset || 0) + view.byteLength > j.buffers[view.buffer].byteLength) throw new Error('bufferView 越界');
  }
  for (const acc of j.accessors || []) {
    if (!Number.isInteger(acc.count) || acc.count < 1 || (!validIndex(j.bufferViews, acc.bufferView) && !acc.sparse)) throw new Error('accessor 数据引用无效');
  }
  const renderedMeshes = new Set(j.nodes.filter((n) => Number.isInteger(n.mesh)).map((n) => n.mesh));
  for (const i of renderedMeshes) if (!validIndex(j.meshes, i)) throw new Error('节点引用不存在的网格');
  if (!renderedMeshes.size) throw new Error('没有节点引用网格');
  for (const mesh of j.meshes) {
    if (!mesh.primitives?.length || mesh.primitives.some((p) => !validIndex(j.accessors, p.attributes?.POSITION))) throw new Error('网格缺少有效 POSITION 顶点数据');
  }
  const skins = (j.skins || []).map((s) => {
    if (!s.joints?.length || s.joints.some((i) => !validIndex(j.nodes, i))) throw new Error('骨骼关节引用无效');
    return s.joints.length;
  });
  const boundNodes = j.nodes.filter((n) => validIndex(j.meshes, n.mesh) && validIndex(j.skins, n.skin));
  for (const node of boundNodes) {
    if (j.meshes[node.mesh].primitives.some((p) => !validIndex(j.accessors, p.attributes?.JOINTS_0) || !validIndex(j.accessors, p.attributes?.WEIGHTS_0))) throw new Error('绑定网格缺少 JOINTS_0 / WEIGHTS_0 数据');
  }
  const animations = (j.animations || []).map((a) => {
    if (!a.channels?.length || !a.samplers?.length) throw new Error('动画缺少 channel 或 sampler');
    for (const ch of a.channels) {
      const sampler = a.samplers[ch.sampler];
      if (!sampler || !validIndex(j.accessors, sampler.input) || !validIndex(j.accessors, sampler.output) || !validIndex(j.nodes, ch.target?.node) || !['translation', 'rotation', 'scale', 'weights'].includes(ch.target?.path)) throw new Error('动画数据引用无效');
    }
    return a.name || '';
  });
  const morphs = [];
  j.meshes.forEach((m, i) => {
    if (!renderedMeshes.has(i)) return;
    const count = Math.min(...m.primitives.map((p) => p.targets?.length || 0));
    for (const p of m.primitives) for (const target of p.targets || []) for (const accessor of Object.values(target)) if (!validIndex(j.accessors, accessor)) throw new Error('形变目标 accessor 引用无效');
    (m.extras?.targetNames || []).slice(0, count).forEach((name) => morphs.push({ mesh: m.name || `mesh_${i}`, target: name }));
  });
  return { bytes: b.length, meshCount: j.meshes.length, boundMeshNodes: boundNodes.length, jointCounts: skins, animations, morphs, limitations: ['仅检查部分 GLB 结构、资源引用与声明能力，不是完整 glTF 规范验证器', '不验证渲染外观、权重质量、动作正确性或形变效果'] };
}

export function checkSkin(dir, manifest, review, character) {
  const errors = [];
  let model = null;
  try {
    if (manifest.schemaVersion !== 1 || manifest.format !== 'glb') throw new Error('manifest 格式版本或模型类型错误');
    if (manifest.id !== character.id || manifest.version !== character.version || manifest.name !== character.name) throw new Error('manifest 角色身份与 character.json 不一致');
    if (manifest.coordinateSystem?.unit !== 'meter' || manifest.coordinateSystem?.up !== '+Y' || manifest.coordinateSystem?.front !== '+Z') throw new Error('请遵循米制、Y向上、+Z朝前的工程约定');
    if (!manifest.model?.endsWith('.glb')) throw new Error('模型入口必须为 .glb');
    model = inspectGlb(inside(path.join(dir, 'export'), manifest.model));
    if (!model.boundMeshNodes) errors.push('模型没有绑定骨骼的网格节点');
    for (const semantic of ANIMATIONS) {
      const name = manifest.animations?.[semantic];
      if (!name || !model.animations.includes(name)) errors.push(`缺少实际动画映射：${semantic}`);
    }
    for (const semantic of ['blinkLeft', 'blinkRight', 'mouthOpen', ...EXPRESSIONS]) {
      const ref = manifest.morphTargets?.[semantic];
      if (!ref?.mesh || !ref?.target || !model.morphs.some((m) => m.mesh === ref.mesh && m.target === ref.target)) errors.push(`缺少实际形变映射：${semantic}`);
    }
    const preview = fs.readFileSync(inside(path.join(dir, 'export'), manifest.preview));
    if (preview.length < 24 || preview.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') errors.push('预览图不是有效 PNG 头');
    const blend = fs.readFileSync(inside(dir, 'source/character.blend'));
    if (blend.length < 12 || blend.toString('ascii', 0, 7) !== 'BLENDER') errors.push('缺少具有 Blender 文件头的可编辑源工程');
  } catch (e) { errors.push(e.message); }
  for (const key of ['referenceConsistency', 'modelAppearance', 'deformation', 'exportReload']) {
    const item = review?.[key];
    if (item?.status !== 'approved' || !item.reviewer || !item.reviewedAt || !item.evidence?.length) errors.push(`视觉/查看器验收尚未记录：${key}`);
    else for (const file of item.evidence) {
      try { if (!fs.statSync(inside(dir, file)).isFile()) throw new Error('证据不是文件'); } catch (e) { errors.push(`${key} 证据缺失/无效：${file}`); }
    }
  }
  for (const sheet of ['expressions', 'details']) {
    try {
      const bytes = fs.readFileSync(inside(dir, `sheets/${sheet}.png`));
      if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('最终参考图不是 PNG');
    } catch (e) { errors.push(`缺少最终${sheet}参考图：${e.message}`); }
  }
  return { schemaVersion: 1, checkedAt: new Date().toISOString(), id: character.id, version: character.version, status: errors.length ? 'incomplete' : 'export-verified', errors, model, applicationIntegration: 'deferred', note: 'export-verified 基于结构检查与人工验收记录；不表示桌宠应用运行已验证。' };
}
