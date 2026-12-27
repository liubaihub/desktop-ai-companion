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

test('提醒:后天按实际日期播报，每天重复到期后改到下一次', () => {
  const now = new Date(2026, 11, 26, 10, 0, 0).getTime();
  const store = { reminders: [] };
  const scheduler = new ReminderScheduler({
    getStore: () => store,
    persist: () => {},
    notify: () => {},
    now: () => now,
  });
  const added = scheduler.add({ note: '交报告', at: { dayOffset: 2, hour: 15, minute: 0 } });
  assert.match(added.spoken, /后天/);
  assert.doesNotMatch(added.spoken, /明天/);

  const daily = scheduler.add({ note: '吃药', at: { dayOffset: 0, hour: 8, minute: 0 }, repeat: 'daily' });
  assert.match(daily.spoken, /每天/);
  const dueAt = store.reminders.find((r) => r.note === '吃药').at;
  scheduler.now = () => dueAt + 1000;
  const notified = [];
  scheduler.notify = (note) => notified.push(note);
  scheduler._check(false);
  assert.deepEqual(notified, ['吃药']);
  const kept = store.reminders.find((r) => r.note === '吃药');
  assert.ok(kept);
  assert.ok(kept.at > dueAt);
});

test('提醒:取消最近一条', () => {
  const now = new Date(2026, 11, 26, 10, 0, 0).getTime();
  const store = { reminders: [] };
  const scheduler = new ReminderScheduler({
    getStore: () => store,
    persist: () => {},
    notify: () => {},
    now: () => now,
  });
  scheduler.add({ note: '开会', at: { dayOffset: 1, hour: 15, minute: 0 } });
  scheduler.add({ note: '吃药', at: { dayOffset: 0, hour: 18, minute: 0 } });
  const cancelled = scheduler.cancel();
  assert.equal(cancelled.ok, true);
  assert.match(cancelled.spoken, /吃药/);
  assert.deepEqual(store.reminders.map((r) => r.note), ['开会']);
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