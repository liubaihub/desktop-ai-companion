'use strict';
/**
 * reminders.cjs —— 本地定时提醒/待办调度器。
 *
 * 数据挂在主进程的 memData.reminders(随记忆 JSON 持久化,重启不丢);
 * 每 10s 检查一次到期项,到期后回调 notify(note)(由主进程发系统通知 + 渲染层字幕);
 * 启动时补发最近 12 小时内错过的提醒(应用没开时到期的)。
 *
 * 纯本地实现,零新依赖;关机/重启期间到期的提醒只在下次启动时补发一次。
 */

const CHECK_INTERVAL_MS = 10000;
const CATCHUP_WINDOW_MS = 12 * 3600 * 1000;
const MAX_REMINDERS = 100;

class ReminderScheduler {
  /**
   * @param {object} opts
   * @param {() => object} opts.getStore 返回持有 reminders 数组的持久对象(memData)
   * @param {() => void}   opts.persist  持久化回调(saveMemSoon)
   * @param {(note: string) => void} opts.notify 到期通知
   * @param {(...args) => void} [opts.log]
   */
  constructor({ getStore, persist, notify, log }) {
    this.getStore = getStore;
    this.persist = persist;
    this.notify = notify;
    this.log = log || (() => {});
    this._timer = null;
    if (!this.getStore().reminders) this.getStore().reminders = [];
  }

  /** 新增提醒。spec: { note, minutes? } 或 { note, at: { dayOffset?, hour, minute? } } */
  add({ note, minutes, at }) {
    note = String(note || '').trim().slice(0, 120);
    if (!note) return { ok: false, spoken: '没听清要提醒什么。' };
    const now = Date.now();
    let when;
    let whenSpoken;

    if (typeof minutes === 'number' && minutes > 0) {
      when = now + minutes * 60000;
      whenSpoken = `${minutes}分钟后`;
    } else if (at && typeof at.hour === 'number') {
      const base = new Date(now);
      const dayOffset = Math.min(2, Math.max(0, at.dayOffset || 0));
      const target = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, at.hour, at.minute || 0, 0, 0);
      if (target.getTime() <= now) target.setDate(target.getDate() + 1); // 已过 → 顺延到明天
      when = target.getTime();
      const hh = target.getHours();
      const mm = String(target.getMinutes()).padStart(2, '0');
      const ampm = hh < 6 ? '凌晨' : hh < 12 ? '上午' : hh < 13 ? '中午' : hh < 18 ? '下午' : '晚上';
      const h12 = hh % 12 === 0 ? 12 : hh % 12;
      whenSpoken = `${target.getDate() === base.getDate() ? '今天' : '明天'}${ampm}${h12}点${mm}分`;
    } else {
      return { ok: false, spoken: '没听清提醒的时间。' };
    }

    const store = this.getStore();
    store.reminders.push({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      at: when,
      note,
      createdAt: now,
    });
    store.reminders.sort((a, b) => a.at - b.at);
    if (store.reminders.length > MAX_REMINDERS) store.reminders.splice(0, store.reminders.length - MAX_REMINDERS);
    this.persist();
    this.log('add', whenSpoken, note);
    return { ok: true, spoken: `好的,${whenSpoken}提醒你「${note}」。` };
  }

  /** 未到期的提醒(最多 20 条,按时间升序) */
  list() {
    const now = Date.now();
    return (this.getStore().reminders || [])
      .filter((r) => r.at > now)
      .sort((a, b) => a.at - b.at)
      .slice(0, 20)
      .map((r) => {
        const d = new Date(r.at);
        const hh = d.getHours();
        const mm = String(d.getMinutes()).padStart(2, '0');
        const ampm = hh < 6 ? '凌晨' : hh < 12 ? '上午' : hh < 13 ? '中午' : hh < 18 ? '下午' : '晚上';
        const h12 = hh % 12 === 0 ? 12 : hh % 12;
        return { id: r.id, note: r.note, whenSpoken: `${d.getMonth() + 1}月${d.getDate()}日${ampm}${h12}点${mm}` };
      });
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
    const now = Date.now();
    const store = this.getStore();
    const list = store.reminders || [];
    const due = list.filter((r) => r.at <= now);
    if (!due.length) return;
    store.reminders = list.filter((r) => r.at > now);
    this.persist();
    // 启动补发时:只通知最近 12 小时内错过的;更早的到期项直接移除、不再打扰
    const notifyList = catchUp
      ? due.filter((r) => r.at >= now - CATCHUP_WINDOW_MS)
      : due;
    for (const r of notifyList) {
      this.log('due', r.note);
      try {
        this.notify(r.note);
      } catch (err) {
        this.log('notify-error', err && err.message);
      }
    }
  }
}

module.exports = { ReminderScheduler };
