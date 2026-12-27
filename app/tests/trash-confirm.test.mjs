import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrashConfirm } from '../src/main/trash-confirm.cjs';

test('删除确认:token 只能用一次，过期后失效', () => {
  let now = 1000;
  const confirm = createTrashConfirm({ ttlMs: 12000, now: () => now });
  const token = confirm.issue({ path: 'C:\\tmp\\a.txt', name: 'a.txt', folder: 'tmp' });
  const hit = confirm.take(token);
  assert.equal(hit.name, 'a.txt');
  assert.equal(confirm.take(token), null);

  const again = confirm.issue({ path: 'C:\\tmp\\b.txt', name: 'b.txt', folder: 'tmp' });
  now = 1000 + 12001;
  assert.equal(confirm.take(again), null);
});
