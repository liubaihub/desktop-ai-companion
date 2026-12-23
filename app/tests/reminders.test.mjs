/**
 * reminders.js 调度器单测 —— 重点覆盖启动补发(12h 窗口)与常规到期。
 * 运行:npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReminderScheduler } from '../src/main/reminders.cjs';

function makeReminder(at, id) {
  return { id, at, note: `note-${id}`, createdAt: at };
}

test('提醒:常规检查只通知 now 之前到期的项', () => {
  const now = Date.now();
  const store = {
    reminders: [
      makeReminder(now - 1000, 'past'),
      makeReminder(now + 60_000, 'future'),
    ],
  };
  const notified = [];
  const scheduler = new ReminderScheduler({
    getStore: () => store,
    persist: () => {},
    notify: (note) => notified.push(note),
  });
  scheduler._check(false);
  assert.deepEqual(notified, ['note-past']);
  assert.deepEqual(store.reminders.map((r) => r.id), ['future']);
});

test('提醒:启动补发只通知最近 12h 内错过的项', () => {
  const now = Date.now();
  const store = {
    reminders: [
      makeReminder(now - 13 * 3600_000, 'too-old'),
      makeReminder(now - 2 * 3600_000, 'missed-recent'),
      makeReminder(now + 60_000, 'future2'),
    ],
  };
  const notified = [];
  const scheduler = new ReminderScheduler({
    getStore: () => store,
    persist: () => {},
    notify: (note) => notified.push(note),
  });
  scheduler._check(true);
  assert.deepEqual(notified, ['note-missed-recent']);
  assert.deepEqual(store.reminders.map((r) => r.id), ['future2']);
});