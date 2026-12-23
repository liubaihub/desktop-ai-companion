import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MODEL_VIEWS = ['front', 'left', 'right', 'back'];
export const VIEW_LABELS = { front: '正面', left: '左侧', right: '右侧', back: '背面' };
export const VIEW_CONVENTION = 'left/right 表示从角色自身左侧/右侧观察；服务槽位如采用不同约定，应明确映射后上传，不能按缩略图排列猜测。';
export const EXPRESSIONS = ['happy', 'sad', 'angry', 'surprised', 'afraid', 'confused', 'shy', 'proud'];
export const ANIMATIONS = ['idle', 'wave', 'listening', 'thinking', 'speaking', 'sleeping'];
export const LABELS = { happy: '开心', sad: '悲伤', angry: '生气', surprised: '惊讶', afraid: '害怕', confused: '疑惑', shy: '害羞', proud: '得意' };

export function assertViewPlan(record) {
  const expected = MODEL_VIEWS.map((view) => `assets/views/${view}.png`);
  if (record && JSON.stringify(record.jobs?.find((job) => job.id === 'views')?.outputs) !== JSON.stringify(expected)) throw new Error('已有视图任务与正/左/右/背四视图规范不同；请使用新角色版本，保留旧提示词与任务记录');
}

export function options(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!/^--[a-z-]+$/.test(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('参数格式：--character <id> --version <version>');
    out[key.slice(2)] = argv[++i];
  }
  return out;
}
export function slug(s) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(s || '') || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:$|_)/i.test(s)) throw new Error(`非法 ID/版本：${s}`);
  return s;
}
export function inside(base, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes(':') || path.isAbsolute(relative)) throw new Error(`非法相对路径：${relative}`);
  const target = path.resolve(base, relative);
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径越界：${relative}`);
  // 阻止通过现有符号链接/目录联接逃出工作目录。
  const realBase = fs.realpathSync(base);
  let probe = target;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  const realRel = path.relative(realBase, real);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) throw new Error(`真实路径越界：${relative}`);
  return target;
}
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}
export const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export function checkCharacter(c) {
  if (c.schemaVersion !== 1) throw new Error('角色规格 schemaVersion 必须为 1');
  slug(c.id); slug(c.version);
  for (const key of ['name', 'description', 'style']) if (typeof c[key] !== 'string' || !c[key].trim()) throw new Error(`角色缺少 ${key}`);
  if (!Array.isArray(c.details) || !c.details.length) throw new Error('details 不能为空');
  const ids = new Set();
  for (const d of c.details) {
    slug(d.id);
    if (ids.has(d.id) || !d.label || !d.description) throw new Error(`细节编号重复或信息缺失：${d.id}`);
    ids.add(d.id);
  }
  if (!Array.isArray(c.palette) || !c.palette.length || c.palette.some((x) => !/^#[0-9a-f]{6}$/i.test(x))) throw new Error('palette 必须是非空 #RRGGBB 色值数组');
  if (!c.features || typeof c.features !== 'object' || Array.isArray(c.features)) throw new Error('缺少 features 角色规格');
}
export function characterContext(opts = options()) {
  const id = slug(opts.character || 'whale-maid-blue');
  const version = slug(opts.version || 'v1');
  const dir = inside(ROOT, `characters/${id}/${version}`);
  const character = readJson(path.join(dir, 'character.json'));
  checkCharacter(character);
  if (character.id !== id || character.version !== version) throw new Error('角色文件内容与目录 ID/版本不一致');
  return { dir, character, opts };
}
export function run(fn) {
  Promise.resolve().then(fn).catch((e) => { console.error(`失败：${e.message}`); process.exitCode = 1; });
}
