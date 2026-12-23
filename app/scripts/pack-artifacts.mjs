import fs from 'node:fs';
import path from 'node:path';

export function buildStamp(value, now = new Date()) {
  const stamp = value || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now).replaceAll('-', '');
  if (!/^\d{8}$/.test(stamp)) throw new Error('BUILD_DATE 必须为 YYYYMMDD');
  return stamp;
}

export function validateBuild(staging, artifact, version, readPackage) {
  const exe = path.join(staging, artifact);
  if (!fs.existsSync(exe) || fs.statSync(exe).size < 1024 * 1024) throw new Error('本次构建未生成完整安装包');
  const fd = fs.openSync(exe, 'r');
  try {
    const header = Buffer.alloc(64);
    fs.readSync(fd, header, 0, 64, 0);
    const signature = Buffer.alloc(4);
    fs.readSync(fd, signature, 0, 4, header.readUInt32LE(60));
    if (header.toString('ascii', 0, 2) !== 'MZ' || !signature.equals(Buffer.from([80, 69, 0, 0]))) throw new Error('安装包不是有效 PE 文件');
  } finally { fs.closeSync(fd); }
  const archive = path.join(staging, 'win-unpacked', 'resources', 'app.asar');
  if (!fs.existsSync(archive) || readPackage(archive).version !== version) throw new Error('随包应用版本不匹配');
  return exe;
}

export function publishBuild(staging, output, artifact, rename = fs.renameSync) {
  // Only move/delete generated directories immediately below this project's release directory.
  if (path.dirname(staging) !== output || !path.basename(staging).startsWith('.pack-')) throw new Error('非法构建目录');
  const moves = [];
  const move = (from, to) => { rename(from, to); moves.push([from, to]); };
  try {
    for (const name of ['win-unpacked', 'builder-debug.yml', 'builder-effective-config.yaml', artifact + '.blockmap', artifact]) {
      const from = path.join(staging, name), to = path.join(output, name);
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(to)) move(to, path.join(staging, 'previous-' + name));
      move(from, to);
    }
  } catch (error) {
    for (const [from, to] of moves.reverse()) {
      try { fs.renameSync(to, from); } catch (rollback) { console.error('[pack] 发布回滚失败:', rollback.message); }
    }
    throw error;
  }
  try { fs.rmSync(staging, { recursive: true, force: true }); }
  catch (error) { console.warn('[pack] 产物已发布，临时目录清理失败:', error.message); }
}
