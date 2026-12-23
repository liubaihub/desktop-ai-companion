import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScanCache } from '../src/main/scan-cache.cjs';

// 可控时钟
function makeClock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('首次未命中执行 loader,TTL 内二次命中(loader 只调一次)', async () => {
  const clock = makeClock();
  const cache = createScanCache({ ttlMs: 1000, now: clock.now });
  let calls = 0;
  const loader = async () => { calls += 1; return ['a']; };
  assert.deepEqual(await cache.get('k', loader), ['a']);
  clock.advance(500);
  assert.deepEqual(await cache.get('k', loader), ['a']);
  assert.equal(calls, 1, 'TTL 内应命中缓存,不再扫描');
});

test('TTL 过期后重新执行 loader', async () => {
  const clock = makeClock();
  const cache = createScanCache({ ttlMs: 1000, now: clock.now });
  let calls = 0;
  const loader = async () => { calls += 1; return calls; };
  assert.equal(await cache.get('k', loader), 1);
  clock.advance(1001);
  assert.equal(await cache.get('k', loader), 2);
  assert.equal(calls, 2);
});

test('单次 ttl 覆盖默认 TTL(删除用短 TTL)', async () => {
  const clock = makeClock();
  const cache = createScanCache({ ttlMs: 60_000, now: clock.now });
  let calls = 0;
  const loader = async () => { calls += 1; return calls; };
  await cache.get('k', loader, { ttl: 100 });
  clock.advance(200); // 超过单次 TTL
  await cache.get('k', loader, { ttl: 100 });
  assert.equal(calls, 2);
});

test('不同 key 互不影响', async () => {
  const clock = makeClock();
  const cache = createScanCache({ ttlMs: 1000, now: clock.now });
  const a = await cache.get('a', async () => 'A');
  const b = await cache.get('b', async () => 'B');
  assert.equal(a, 'A');
  assert.equal(b, 'B');
  assert.equal(cache.size(), 2);
});

test('invalidate(key) 只失效单条;invalidate() 清空全部', async () => {
  const clock = makeClock();
  const cache = createScanCache({ ttlMs: 60_000, now: clock.now });
  let calls = 0;
  const loader = async () => { calls += 1; return calls; };
  await cache.get('k1', loader);
  await cache.get('k2', loader);
  cache.invalidate('k1');
  await cache.get('k1', loader); // 重扫
  await cache.get('k2', loader); // 仍命中
  assert.equal(calls, 3);
  cache.invalidate();
  assert.equal(cache.size(), 0);
  await cache.get('k1', loader);
  assert.equal(calls, 4);
});