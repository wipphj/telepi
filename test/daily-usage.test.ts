import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DailyUsageStore } from '../src/daily-usage.js';
import type { BillingMessage } from '../src/billing.js';

function tmpDir(prefix = 'telepi-daily-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const peak = (day: number, hour = 10) => Date.UTC(2026, 11, day, hour - 8, 0, 0);

function deepseekMsg(ts: number): BillingMessage {
  return {
    role: 'assistant',
    provider: 'deepseek',
    model: 'deepseek-flash',
    timestamp: ts,
    usage: {
      input: 1_000_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { total: 0 },
    },
  };
}

test('DailyUsageStore: 按上海日期累计并持久化', () => {
  const file = path.join(tmpDir(), 'usage-daily.json');
  const store = new DailyUsageStore(file);
  store.load();

  // 2026-12-22 10:00 高峰：input 1M * ¥2 = ¥2
  const day = store.recordMessages([deepseekMsg(peak(22))], peak(22));
  assert.equal(day.turns, 1);
  assert.ok(Math.abs(day.cny - 2) < 1e-9);
  assert.equal(store.getDay('2026-12-22').cny, 2);

  // 2026-12-23 20:00 空闲：input 1M * ¥1 = ¥1
  store.recordMessages([deepseekMsg(peak(23, 20))], peak(23, 20));
  assert.equal(store.getDay('2026-12-22').cny, 2);
  assert.ok(Math.abs(store.getDay('2026-12-23').cny - 1) < 1e-9);
  assert.equal(fs.existsSync(`${file}.tmp`), false);

  // 重新加载后数据仍在
  const store2 = new DailyUsageStore(file);
  store2.load();
  assert.ok(Math.abs(store2.getDay('2026-12-22').cny - 2) < 1e-9);
  assert.ok(Math.abs(store2.getDay('2026-12-23').cny - 1) < 1e-9);
  assert.equal(store2.getDay('2026-12-24').turns, 0);
});

test('DailyUsageStore: 多消息跨午夜按消息时间戳归属', () => {
  const file = path.join(tmpDir(), 'usage-daily.json');
  const store = new DailyUsageStore(file);
  // 23:59 +08 = 15:59Z
  const late = Date.UTC(2026, 11, 22, 15, 59);
  // 00:01 +08 = 16:01Z（次日）
  const early = Date.UTC(2026, 11, 22, 16, 1);
  store.recordMessages([deepseekMsg(late), deepseekMsg(early)], early);
  assert.equal(store.getDay('2026-12-22').turns, 1);
  assert.equal(store.getDay('2026-12-23').turns, 1);
});

test('DailyUsageStore: reconcileTodayFromSessionDir 只统计当天消息并保留历史', () => {
  const root = tmpDir();
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const file = path.join(root, 'usage-daily.json');
  const store = new DailyUsageStore(file);
  store.load();
  store.recordMessages([deepseekMsg(peak(21))], peak(21)); // 昨天历史 ¥2

  const now = peak(22, 12);
  const todayFile = path.join(sessions, 'today.jsonl');
  const lines = [
    JSON.stringify({ type: 'message', message: deepseekMsg(peak(22, 10)) }), // 今天高峰 ¥2
    JSON.stringify({ type: 'message', message: deepseekMsg(peak(22, 20)) }), // 今天空闲 ¥1
    JSON.stringify({ type: 'message', message: deepseekMsg(peak(21, 10)) }), // 昨天，不应计入今天
    JSON.stringify({ type: 'message', message: { role: 'user', timestamp: peak(22) } }),
    'not-json',
    '',
  ];
  fs.writeFileSync(todayFile, lines.join('\n'));
  fs.utimesSync(todayFile, new Date(), new Date(now));

  // 另一个旧文件（mtime 早于今天，应跳过）
  const oldFile = path.join(sessions, 'old.jsonl');
  fs.writeFileSync(oldFile, JSON.stringify({ type: 'message', message: deepseekMsg(peak(22, 10)) }));
  const oldTime = new Date(Date.UTC(2026, 11, 21, 0, 0));
  fs.utimesSync(oldFile, oldTime, oldTime);

  const today = store.reconcileTodayFromSessionDir(sessions, now);
  assert.equal(today.turns, 2);
  assert.ok(Math.abs(today.cny - 3) < 1e-9);
  assert.ok(Math.abs(today.exactCny - 3) < 1e-9);
  // 历史日期不受影响
  assert.ok(Math.abs(store.getDay('2026-12-21').cny - 2) < 1e-9);

  const store2 = new DailyUsageStore(file);
  store2.load();
  assert.ok(Math.abs(store2.getToday(now).cny - 3) < 1e-9);
});
