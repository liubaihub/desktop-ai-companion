import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectExpired, pruneDir } from '../src/main/retention.cjs';

const D = (days) => days * 24 * 3600 * 1000;

test('selectExpired:超龄条目被选中', () => {
  const now = 1_000_000_000;
  const entries = [
    { name: 'old.log', mtimeMs: now - D(10) },
    { name: 'new.log', mtimeMs: now - D(1) },
  ];
  const out = selectExpired(entries, { maxAgeMs: D(7), now });
  assert.deepEqual(out.map((e) => e.name), ['old.log']);
});

test('selectExpired:超量保留最新 N 个', () => {
  const now = 1_000_000_000;
  const entries = [
    { name: 'a', mtimeMs: now - 4000 },
    { name: 'b', mtimeMs: now - 3000 },
    { name: 'c', mtimeMs: now - 2000 },
    { name: 'd', mtimeMs: now - 1000 },
  ];
  const out = selectExpired(entries, { maxCount: 2, now });
  assert.deepEqual(out.map((e) => e.name).sort(), ['a', 'b']);
});

test('selectExpired:天龄与数量叠加,谁也不重复', () => {
  const now = 1_000_000_000;
  const entries = [
    { name: 'ancient', mtimeMs: now - D(30) },
    { name: 'x', mtimeMs: now - 4000 },
    { name: 'y', mtimeMs: now - 3000 },
    { name: 'z', mtimeMs: now - 1000 },
  ];
  const out = selectExpired(entries, { maxAgeMs: D(7), maxCount: 1, now });
  // ancient 超龄;x/y 超量(保留最新的 z)
  assert.deepEqual(out.map((e) => e.name).sort(), ['ancient', 'x', 'y']);
  assert.equal(new Set(out.map((e) => e.name)).size, out.length);
});

test('selectExpired:都不触发则全保留', () => {
  const now = 1_000_000_000;
  const entries = [{ name: 'a', mtimeMs: now - 1000 }];
  assert.equal(selectExpired(entries, { maxAgeMs: D(7), maxCount: 10, now }).length, 0);
});

test('pruneDir:真实目录按数量与天龄删除,且保留最新', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'retention-'));
  try {
    const old = path.join(dir, 'companion-20200101.log');
    const k1 = path.join(dir, 'companion-20260101.log');
    const k2 = path.join(dir, 'companion-20260102.log');
    const k3 = path.join(dir, 'companion-20260103.log');
    for (const f of [old, k1, k2, k3]) await fsp.writeFile(f, 'x');
    const now = Date.now();
    await fsp.utimes(old, new Date(now - D(30)), new Date(now - D(30)));
    await fsp.utimes(k1, new Date(now - 3000), new Date(now - 3000));
    await fsp.utimes(k2, new Date(now - 2000), new Date(now - 2000));
    await fsp.utimes(k3, new Date(now - 1000), new Date(now - 1000));

    const r = await pruneDir(dir, {
      maxAgeMs: D(7),
      maxCount: 1,
      filter: (n) => /^companion-\d{8}\.log$/.test(n),
    });
    // 删除:超龄的 old + 超量的 k1,k2;保留最新 k3
    assert.equal(r.removed, 3);
    const left = (await fsp.readdir(dir)).sort();
    assert.deepEqual(left, ['companion-20260103.log']);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('pruneDir:filter 只删匹配项,目录不存在时安全返回', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'retention-'));
  try {
    await fsp.writeFile(path.join(dir, 'keep.txt'), 'x');
    await fsp.writeFile(path.join(dir, 'shot.png'), 'x');
    const r = await pruneDir(dir, { maxCount: 0, filter: (n) => /\.png$/i.test(n) });
    assert.equal(r.removed, 1);
    assert.deepEqual(await fsp.readdir(dir), ['keep.txt']);
    const miss = await pruneDir(path.join(dir, 'nope'), { maxCount: 0 });
    assert.deepEqual(miss, { removed: 0, bytes: 0 });
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});