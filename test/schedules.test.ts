import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ScheduleStore,
  describeCron,
  formatInterval,
  parseDurationMs,
  parseScheduleInput,
  parseShanghaiDateTime,
  type ScheduleJob,
} from '../src/schedules.js';

const NOW = Date.UTC(2026, 11, 22, 0, 0, 0); // 2026-12-22 08:00 Asia/Shanghai

test('parseDurationMs / formatInterval', () => {
  assert.equal(parseDurationMs('30s'), 30_000);
  assert.equal(parseDurationMs('10m'), 600_000);
  assert.equal(parseDurationMs('2h'), 7_200_000);
  assert.equal(parseDurationMs('1d'), 86_400_000);
  assert.equal(parseDurationMs('2w'), 14 * 86_400_000);
  assert.equal(parseDurationMs('abc'), null);
  assert.equal(parseDurationMs('0m'), null);
  assert.equal(formatInterval(600_000), '10m');
  assert.equal(formatInterval(7_200_000), '2h');
  assert.equal(formatInterval(86_400_000), '1d');
});

test('parseShanghaiDateTime: 无时区按 UTC+8 解析，带时区按原值', () => {
  assert.equal(parseShanghaiDateTime('2026-12-31 09:00'), Date.UTC(2026, 11, 31, 1, 0, 0));
  assert.equal(parseShanghaiDateTime('2026-12-31T09:00:30'), Date.UTC(2026, 11, 31, 1, 0, 30));
  assert.equal(parseShanghaiDateTime('2026-12-31'), Date.UTC(2026, 11, 30, 16, 0, 0));
  assert.equal(parseShanghaiDateTime('2026-12-31T09:00:00Z'), Date.UTC(2026, 11, 31, 9, 0, 0));
  assert.equal(parseShanghaiDateTime('2026-02-31 09:00'), null);
  assert.equal(parseShanghaiDateTime('not-a-date'), null);
});

test('parseScheduleInput: 相对时间默认 once', () => {
  const r = parseScheduleInput('+10m', undefined, NOW);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.type, 'once');
    assert.equal(r.nextRunAt, NOW + 10 * 60 * 1000);
  }
  const bare = parseScheduleInput('30m', undefined, NOW);
  assert.equal(bare.ok, true);
  if (bare.ok) {
    assert.equal(bare.type, 'once');
    assert.equal(bare.nextRunAt, NOW + 30 * 60 * 1000);
  }
});

test('parseScheduleInput: interval 类型', () => {
  const r = parseScheduleInput('30m', 'interval', NOW);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.type, 'interval');
    assert.equal(r.intervalMs, 30 * 60 * 1000);
    assert.equal(r.nextRunAt, NOW + 30 * 60 * 1000);
  }
  const bad = parseScheduleInput('0 9 * * *', 'interval', NOW);
  assert.equal(bad.ok, false);
});

test('parseScheduleInput: 具体时间（上海时区）', () => {
  const r = parseScheduleInput('2026-12-31 09:00', 'once', NOW);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.type, 'once');
    assert.equal(r.nextRunAt, Date.UTC(2026, 11, 31, 1, 0, 0));
  }
  const past = parseScheduleInput('2026-01-01 09:00', 'once', NOW);
  assert.equal(past.ok, false);
  if (!past.ok) assert.match(past.error, /已过去/);
});

test('parseScheduleInput: cron 每月15号9点 & 每天9点', () => {
  const monthly = parseScheduleInput('0 9 15 * *', undefined, NOW);
  assert.equal(monthly.ok, true);
  if (monthly.ok) {
    assert.equal(monthly.type, 'cron');
    // 2026-12-15 已过，下一次是 2027-01-15 09:00 +08 = 01:00Z
    assert.equal(monthly.nextRunAt, Date.UTC(2027, 0, 15, 1, 0, 0));
  }
  const daily = parseScheduleInput('0 9 * * *', undefined, NOW);
  assert.equal(daily.ok, true);
  if (daily.ok) assert.equal(daily.nextRunAt, Date.UTC(2026, 11, 22, 1, 0, 0));
});

test('parseScheduleInput: cron 倒数第二天 L-1 与最后一天 L', () => {
  const secondLast = parseScheduleInput('0 9 L-1 * *', undefined, NOW);
  assert.equal(secondLast.ok, true);
  if (secondLast.ok) {
    // 2026-12-30 09:00 +08 = 01:00Z
    assert.equal(secondLast.nextRunAt, Date.UTC(2026, 11, 30, 1, 0, 0));
  }
  // 过了 12-30 09:00 之后下一次是 2027-01-30 09:00
  const afterDec30 = parseScheduleInput(
    '0 9 L-1 * *',
    'cron',
    Date.UTC(2026, 11, 30, 2, 0, 0)
  );
  assert.equal(afterDec30.ok, true);
  if (afterDec30.ok) assert.equal(afterDec30.nextRunAt, Date.UTC(2027, 0, 30, 1, 0, 0));

  const lastDay = parseScheduleInput('0 9 L * *', undefined, NOW);
  assert.equal(lastDay.ok, true);
  if (lastDay.ok) assert.equal(lastDay.nextRunAt, Date.UTC(2026, 11, 31, 1, 0, 0));

  const invalid = parseScheduleInput('0 9 L-30 * *', 'cron', NOW);
  assert.equal(invalid.ok, false);
});

test('parseScheduleInput: 无效输入返回错误', () => {
  const badCron = parseScheduleInput('99 99 * * *', 'cron', NOW);
  assert.equal(badCron.ok, false);
  const empty = parseScheduleInput('   ', undefined, NOW);
  assert.equal(empty.ok, false);
  const nonsense = parseScheduleInput('随便写点什么', undefined, NOW);
  assert.equal(nonsense.ok, false);
});

test('describeCron 常见表达式人性化', () => {
  assert.equal(describeCron('0 9 15 * *'), '每月15号 09:00');
  assert.equal(describeCron('0 9 * * *'), '每天 09:00');
  assert.equal(describeCron('30 8 * * 1-5'), '工作日 08:30');
  assert.equal(describeCron('0 9 L-1 * *'), '每月倒数第2天 09:00');
  assert.equal(describeCron('0 9 L * *'), '每月最后一天 09:00');
  assert.equal(describeCron('*/5 * * * *'), 'cron */5 * * * *');
});

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-sched-')), 'schedules.json');
}

test('ScheduleStore: 原子保存/读取，损坏文件抛错', () => {
  const f = tmpFile();
  const store = new ScheduleStore(f);
  assert.deepEqual(store.load(), []);

  const job: ScheduleJob = {
    id: 'abc123',
    kind: 'reminder',
    type: 'once',
    schedule: new Date(NOW).toISOString(),
    text: '喝水',
    chatId: 7,
    enabled: true,
    createdAt: NOW,
    nextRunAt: NOW + 60_000,
    runCount: 0,
  };
  store.save([job]);
  assert.equal(fs.existsSync(`${f}.tmp`), false);
  const loaded = store.load();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]!.text, '喝水');
  assert.equal(loaded[0]!.id, 'abc123');

  fs.writeFileSync(f, '{broken');
  assert.throws(() => store.load());
});
