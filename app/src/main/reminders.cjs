'use strict';
/**
 * reminders.cjs —— 本地定时提醒/待办调度器。
 *
 * 数据挂在主进程的 memData.reminders(随记忆 JSON 持久化,重启不丢);
 * 每 10s 检查一次到期项,到期后回调 notify(note)(由主进程发系统通知 + 渲染层字幕);
 * 启动时补发最近 12 小时内错过的提醒(应用没开时到期的)。
 * 每天重复的提醒到期后改到下一次,不删除。
 *
 * 纯本地实现,零新依赖;关机/重启期间到期的提醒只在下次启动时补发一次。
 */

const CHECK_INTERVAL_MS = 10000;
const CATCHUP_WINDOW_MS = 12 * 3600 * 1000;
const MAX_REMINDERS = 100;

function periodLabel(hh) {
  return hh < 6 ? '凌晨' : hh < 12 ? '上午' : hh < 13 ? '中午' : hh < 18 ? '下午' : '晚上';
}

function clockSpoken(date) {
  const hh = date.getHours();
  const mm = String(date.getMinutes()).padStart(2, '0');
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${periodLabel(hh)}${h12}点${mm}分`;
}

function dayLabel(target, base) {
  const start = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  const day = new Date(target.getFullYear(), target.getMonth(), target.getDate());
  const diff = Math.round((day.getTime() - start.getTime()) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === 2) return '后天';
  return `${target.getMonth() + 1}月${target.getDate()}日`;
}

function nextDailyAt(at, now) {
  const next = new Date(at);
  while (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

class ReminderScheduler {
  /**
   * @param {object} opts
   * @param {() => object} opts.getStore 返回持有 reminders 数组的持久对象(memData)
   * @param {() => void}   opts.persist  持久化回调(saveMemSoon)
   * @param {(note: string) => void} opts.notify 到期通知
   * @param {(...args) => void} [opts.log]
   * @param {() => number} [opts.now]
   */
  constructor({ getStore, persist, notify, log, now }) {
    this.getStore = getStore;
    this.persist = persist;
    this.notify = notify;
    this.log = log || (() => {});
    this.now = now || (() => Date.now());
    this._timer = null;
    if (!this.getStore().reminders) this.getStore().reminders = [];
  }

  /** 新增提醒。spec: { note, minutes? , repeat? } 或 { note, at: { dayOffset?, hour, minute? }, repeat? } */
  add({ note, minutes, at, repeat }) {
    note = String(note || '').trim().slice(0, 120);
    if (!note) return { ok: false, spoken: '没听清要提醒什么。' };
    const now = this.now();
    let when;
    let whenSpoken;
    const daily = repeat === 'daily';

    if (typeof minutes === 'number' && minutes > 0) {
      when = now + minutes * 60000;
      whenSpoken = `${minutes}分钟后`;
    } else if (at && typeof at.hour === 'number') {
      const base = new Date(now);
      const dayOffset = Math.min(2, Math.max(0, at.dayOffset || 0));
      const target = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, at.hour, at.minute || 0, 0, 0);
      if (target.getTime() <= now) target.setDate(target.getDate() + 1); // 已过 → 顺延到明天
      when = target.getTime();
      whenSpoken = `${daily ? '每天' : dayLabel(target, base)}${clockSpoken(target)}`;
    } else {
      return { ok: false, spoken: '没听清提醒的时间。' };
    }

    const store = this.getStore();
    store.reminders.push({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      at: when,
      note,
      createdAt: now,
      ...(daily ? { repeat: 'daily' } : {}),
    });
    store.reminders.sort((a, b) => a.at - b.at);
    if (store.reminders.length > MAX_REMINDERS) store.reminders.splice(0, store.reminders.length - MAX_REMINDERS);
    this.persist();
    this.log('add', whenSpoken, note);
    return { ok: true, spoken: `好的,${whenSpoken}提醒你「${note}」。` };
  }

  /** 未到期的提醒(最多 20 条,按时间升序) */
  list() {
    const now = this.now();
    return (this.getStore().reminders || [])
      .filter((r) => r.at > now)
      .sort((a, b) => a.at - b.at)
      .slice(0, 20)
      .map((r) => {
        const d = new Date(r.at);
        const whenSpoken = `${r.repeat === 'daily' ? '每天' : `${d.getMonth() + 1}月${d.getDate()}日`}${clockSpoken(d)}`;
        return { id: r.id, note: r.note, at: r.at, repeat: r.repeat || '', whenSpoken };
      });
  }

  remove(id) {
    const store = this.getStore();
    const before = (store.reminders || []).length;
    store.reminders = (store.reminders || []).filter((r) => r.id !== id);
    if (store.reminders.length === before) return false;
    this.persist();
    return true;
  }

  /** 取消提醒。all 为真时清空;否则取消最近一条还没到的。 */
  cancel({ all = false } = {}) {
    const store = this.getStore();
    const now = this.now();
    const upcoming = (store.reminders || []).filter((r) => r.at > now).sort((a, b) => a.at - b.at);
    if (!upcoming.length) return { ok: false, spoken: '现在没有可以取消的提醒。' };
    if (all) {
      store.reminders = (store.reminders || []).filter((r) => r.at <= now);
      this.persist();
      return { ok: true, spoken: `已取消全部 ${upcoming.length} 条提醒。` };
    }
    const next = upcoming[0];
    store.reminders = (store.reminders || []).filter((r) => r.id !== next.id);
    this.persist();
    const d = new Date(next.at);
    return { ok: true, spoken: `已取消${dayLabel(d, new Date(now))}${clockSpoken(d)}的「${next.note}」。` };
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this._check(), CHECK_INTERVAL_MS);
    this._timer.unref?.();
    // 启动补发:应用关闭期间到期的提醒
    this._check(true);
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _check(catchUp = false) {
    const now = this.now();
    const store = this.getStore();
    const list = store.reminders || [];
    const kept = [];
    const notifyList = [];
    for (const reminder of list) {
      if (reminder.at > now) {
        kept.push(reminder);
        continue;
      }
      const recent = reminder.at >= now - CATCHUP_WINDOW_MS;
      if (!catchUp || recent) notifyList.push(reminder);
      if (reminder.repeat === 'daily') {
        kept.push({ ...reminder, at: nextDailyAt(reminder.at, now) });
      }
    }
    if (!notifyList.length && kept.length === list.length) return;
    store.reminders = kept;
    this.persist();
    for (const reminder of notifyList) {
      this.log('due', reminder.note);
      try {
        this.notify(reminder.note);
      } catch (err) {
        this.log('notify-error', err && err.message);
      }
    }
  }
}

module.exports = { ReminderScheduler };
