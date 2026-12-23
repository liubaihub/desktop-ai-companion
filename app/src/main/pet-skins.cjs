'use strict';
/**
 * pet-skins.cjs —— 桌宠 Live2D 皮肤库(扫描/导入/路径防护)。
 *
 * 皮肤来源(两处,扫描合并):
 *   imported  %APPDATA%/ai-desktop-companion/petskins/   「导入皮肤」按钮复制进来的
 *   external  config.ui.petSkinsDir(空则回落 D:\桌宠\皮肤,存在才启用)   直接引用不复制
 *
 * 一个皮肤 = 一个子文件夹,内含恰好作为入口的 *.model3.json(BongoCat 皮肤生态的标准布局,
 * 实测 22 套全部可直接加载:引用零缺失、moc3 版本 3.3/4.0)。导入时做同样校验,不合格拒收。
 *
 * 模型文件由渲染层经 petfile:// 协议加载;resolveSkinUrl() 负责把 (root,dir,file) 映射成
 * 协议 URL,协议侧用 resolveSkinFile() 做根目录 contained 校验,防路径穿越。
 */

const fs = require('node:fs');
const path = require('node:path');
const { inspectVrmFile } = require('./vrm-assets.cjs');

// 约定俗成的默认外部皮肤目录(用户素材所在);可在设置里改 ui.petSkinsDir 覆盖
const DEFAULT_EXTERNAL_DIR = 'D:\\桌宠\\皮肤';

/** model3.json 文本解析(CRLF 清洗:BongoCat 皮肤全是 CRLF 行尾,不清洗会污染路径校验) */
function parseModel3(text) {
  return JSON.parse(String(text || '').replace(/\r/g, ''));
}

/**
 * 校验皮肤文件夹引用完整性:FileReferences 声明的每个文件都必须存在。
 * 返回缺失相对路径数组(空数组 = 可直接加载)。
 */
function validateSkinDir(dirAbs, json) {
  const fr = json?.FileReferences || {};
  const refs = [];
  if (fr.Moc) refs.push(fr.Moc);
  for (const t of fr.Textures || []) refs.push(t);
  if (fr.Physics) refs.push(fr.Physics);
  for (const ex of fr.Expressions || []) refs.push(ex.File);
  for (const group of Object.values(fr.Motions || {})) {
    for (const m of group || []) refs.push(m.File);
  }
  return refs.filter((rel) => typeof rel !== 'string' || !containedFile(dirAbs, rel));
}

function containedFile(base, rel) {
  try {
    const realBase = fs.realpathSync(base);
    const abs = fs.realpathSync(path.resolve(base, rel));
    return abs.startsWith(realBase + path.sep) && fs.statSync(abs).isFile() ? abs : null;
  } catch { return null; }
}

/** 扫描一个根目录下的皮肤文件夹(每文件夹取第一个 *.model3.json) */
function scanRoot(rootAbs, source) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(rootAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const dir = path.join(rootAbs, e.name);
    let m3File = '';
    try {
      m3File = fs.readdirSync(dir).find((f) => f.endsWith('.model3.json')) || '';
    } catch {
      continue;
    }
    const vrmFile = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith('.vrm'));
    if (vrmFile) {
      const entry = { id: `${source}/${e.name}`, source, dir: e.name, format: 'vrm', model: vrmFile, motions: 0, expressions: 0, missing: [] };
      try {
        const safeFile = containedFile(dir, vrmFile);
        if (!safeFile) throw new Error('角色文件路径无效');
        entry.info = inspectVrmFile(safeFile); entry.expressions = entry.info.expressions.length;
      } catch (err) { entry.missing = [err.message]; }
      out.push(entry); continue;
    }
    if (!m3File) continue;
    const skin = {
      id: `${source}/${e.name}`,
      source,
      dir: e.name,
      model3: m3File,
      format: 'live2d',
      motions: 0,
      expressions: 0,
      missing: [],
    };
    try {
      const json = parseModel3(fs.readFileSync(path.join(dir, m3File), 'utf8'));
      skin.missing = validateSkinDir(dir, json);
      skin.motions = Object.values(json?.FileReferences?.Motions || {}).reduce(
        (n, g) => n + (g?.length || 0),
        0,
      );
      skin.expressions = (json?.FileReferences?.Expressions || []).length;
    } catch (err) {
      skin.missing = [`model3.json 解析失败:${err.message}`];
    }
    out.push(skin);
  }
  return out;
}

/** 皮肤库清单:imported(用户导入) + external(外部目录,可配);都标好来源与完整性 */
function listSkins({ importedRoot, externalRoot, bundledRoot } = {}) {
  const roots = [];
  if (bundledRoot && fs.existsSync(bundledRoot)) roots.push({ root: 'bundled', abs: bundledRoot });
  if (importedRoot && fs.existsSync(importedRoot)) roots.push({ root: 'imported', abs: importedRoot });
  if (externalRoot && fs.existsSync(externalRoot)) roots.push({ root: 'external', abs: externalRoot });
  const skins = [];
  for (const r of roots) skins.push(...scanRoot(r.abs, r.root));
  return skins;
}

/**
 * (root, dir, rel) -> 磁盘绝对路径;带 contained 校验(解析后必须仍在对应根目录内),
 * petfile:// 协议侧用它防路径穿越。返回 null 表示非法。
 */
function resolveSkinFile({ importedRoot, externalRoot, bundledRoot }, root, dir, rel) {
  const base = root === 'imported' ? importedRoot : root === 'external' ? externalRoot : root === 'bundled' ? bundledRoot : null;
  if (!base) return null;
  if (!dir || /[\\/]/.test(dir) || dir === '.' || dir === '..') return null;
  const normBase = path.resolve(base);
  const skinDir = path.resolve(base, dir);
  if (!skinDir.startsWith(normBase + path.sep)) return null;
  try { if (!fs.realpathSync(skinDir).startsWith(fs.realpathSync(base) + path.sep)) return null; } catch { return null; }
  return containedFile(skinDir, rel);
}

/** petfile:// URL(root 标识 + 目录 + 文件,逐段 encodeURIComponent) */
function skinUrl(root, dir, file) {
  const enc = (s) => encodeURIComponent(String(s || ''));
  return `petfile://${root}/${enc(dir)}/${enc(file)}`;
}

function parseSkinUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'petfile:') throw new Error('Invalid model protocol');
  const [dir, ...files] = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  return { root: parsed.hostname, dir: dir || '', rel: files.join('/') };
}

/** 导入校验:文件夹里有 model3.json 且引用完整才收;返回 { ok, reason?, json? } */
function checkImportDir(dirAbs) {
  let m3File = '';
  try {
    m3File = fs.readdirSync(dirAbs).find((f) => f.endsWith('.model3.json')) || '';
  } catch {
    return { ok: false, reason: '读不了这个文件夹' };
  }
  if (!m3File) return { ok: false, reason: '文件夹里没有 *.model3.json(不是 Live2D 皮肤?)' };
  try {
    const json = parseModel3(fs.readFileSync(path.join(dirAbs, m3File), 'utf8'));
    const missing = validateSkinDir(dirAbs, json);
    if (missing.length) {
      return { ok: false, reason: `模型文件缺失:${missing.slice(0, 3).join('、')}` };
    }
    return { ok: true, json };
  } catch (err) {
    return { ok: false, reason: `model3.json 解析失败:${err.message}` };
  }
}

/** 递归复制文件夹(fs.cpSync 薄包装,便于测试时替换) */
function copyDir(src, dest) {
  if (fs.existsSync(dest)) throw new Error('目标角色目录已存在');
  fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: true, dereference: false });
}

function uniqueImportDir(root, stem) {
  fs.mkdirSync(root, { recursive: true });
  let name = stem;
  for (let i = 2; fs.existsSync(path.join(root, name)); i++) name = `${stem}-${i}`;
  return path.join(root, name);
}

module.exports = {
  DEFAULT_EXTERNAL_DIR,
  parseModel3,
  validateSkinDir,
  listSkins,
  resolveSkinFile,
  skinUrl,
  parseSkinUrl,
  checkImportDir,
  copyDir,
  uniqueImportDir,
};
