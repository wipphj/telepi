import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReminderScheduler, formatJobLine } from '../src/scheduler.js';
import { ScheduleStore, type ScheduleJob } from '../src/schedules.js';
import type { FileLogger } from '../src/logger.js';
import type { TelegramClient } from '../src/tg.js';

const noopLogger = { log: () => undefined } as unknown as FileLogger;

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-schedrun-')), 'schedules.json');
}

function fakeTg(): { tg: TelegramClient; sent: Array<{ chatId: number; text: string }>; failNext: boolean } {
  const box = {
    sent: [] as Array<{ chatId: number; text: string }>,
    failNext: false,
    tg: undefined as unknown as TelegramClient,
  };
  box.tg = {
    async sendMessage(chatId: number, text: string): Promise<number | null> {
      if (box.failNext) {
        box.failNext = false;
        return null;
      }
      box.sent.push({ chatId, text });
      return box.sent.length;
    },
  } as unknown as TelegramClient;
  return box;
}

test('ReminderScheduler: once 提醒到点发送并停用，重启持久化', async () => {
  const file = tmpFile();
  const fake = fakeTg();
  let now = 1_700_000_000_000;
  const sched = new ReminderScheduler({ filePath: file, tg: fake.tg, logger: noopLogger, now: () => now });

  const res = sched.addReminder({ chatId: 7, scheduleInput: '+10m', text: '测量身高体重' });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.job.nextRunAt, now + 10 * 60 * 1000);
  assert.equal(sched.list(7).length, 1);
  assert.match(formatJobLine(res.job), /测量身高体重/);

  // 未到点不发
  await sched.tick(now + 9 * 60 * 1000);
  assert.equal(fake.sent.length, 0);

  // 到点发送
  const dueAt = now + 10 * 60 * 1000;
  await sched.tick(dueAt);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.chatId, 7);
  assert.equal(fake.sent[0]!.text, '⏰ 提醒：测量身高体重');
  const job = sched.list(7)[0]!;
  assert.equal(job.enabled, false);
  assert.equal(job.nextRunAt, null);
  assert.equal(job.runCount, 1);
  assert.equal(job.lastStatus, 'sent');

  // 重复 tick 不再发送
  await sched.tick(dueAt + 60_000);
  assert.equal(fake.sent.length, 1);

  // 重启后仍可读取（已完成任务不再触发）
  const sched2 = new ReminderScheduler({
    filePath: file,
    tg: fake.tg,
    logger: noopLogger,
    now: () => dueAt + 120_000,
  });
  sched2.start();
  sched2.stop();
  assert.equal(sched2.list(7).length, 1);
  assert.equal(sched2.list(7)[0]!.enabled, false);
});

test('ReminderScheduler: 错过的提醒 24h 内补发并标注延迟', async () => {
  const file = tmpFile();
  const fake = fakeTg();
  const now = 1_700_000_000_000;
  const sched = new ReminderScheduler({ filePath: file, tg: fake.tg, logger: noopLogger, now: () => now });
  const res = sched.addReminder({ chatId: 7, scheduleInput: '+10m', text: '吃药' });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const dueAt = res.job.nextRunAt!;
  await sched.tick(dueAt + 5 * 60 * 1000); // 迟到 5 分钟
  assert.equal(fake.sent.length, 1);
  assert.match(fake.sent[0]!.text, /延迟提醒：吃药/);
  assert.match(fake.sent[0]!.text, /原定/);
});

test('ReminderScheduler: interval 循环触发并推进 nextRunAt', async () => {
  const file = tmpFile();
  const fake = fakeTg();
  let now = 1_700_000_000_000;
  const sched = new ReminderScheduler({ filePath: file, tg: fake.tg, logger: noopLogger, now: () => now });
  const res = sched.addReminder({ chatId: 7, type: 'interval', scheduleInput: '30m', text: '站起来活动' });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const dueAt = res.job.nextRunAt!;
  await sched.tick(dueAt);
  assert.equal(fake.sent.length, 1);
  let job = sched.list(7)[0]!;
  assert.equal(job.enabled, true);
  assert.equal(job.nextRunAt, dueAt + 30 * 60 * 1000);
  assert.equal(job.runCount, 1);

  // 同一时刻不再触发
  await sched.tick(dueAt);
  assert.equal(fake.sent.length, 1);

  // 下一次触发
  await sched.tick(dueAt + 30 * 60 * 1000);
  assert.equal(fake.sent.length, 2);
  job = sched.list(7)[0]!;
  assert.equal(job.runCount, 2);

  const removed = sched.remove(job.id, 7);
  assert.equal(removed.ok, true);
  assert.equal(sched.list(7).length, 0);
});

test('ReminderScheduler: cron 提醒触发并计算下一次', async () => {
  const file = tmpFile();
  const fake = fakeTg();
  const now = Date.UTC(2026, 11, 22, 0, 0, 0);
  const sched = new ReminderScheduler({ filePath: file, tg: fake.tg, logger: noopLogger, now: () => now });
  const res = sched.addReminder({ chatId: 7, scheduleInput: '0 9 15 * *', text: '测量身高体重' });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const firstDue = Date.UTC(2027, 0, 15, 1, 0, 0);
  assert.equal(res.job.nextRunAt, firstDue);
  await sched.tick(firstDue);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.text, '⏰ 提醒：测量身高体重');
  const job = sched.list(7)[0]!;
  assert.equal(job.nextRunAt, Date.UTC(2027, 1, 15, 1, 0, 0));
});

test('ReminderScheduler: disable/enable 与错误处理', async () => {
  const file = tmpFile();
  const fake = fakeTg();
  let now = 1_700_000_000_000;
  const sched = new ReminderScheduler({ filePath: file, tg: fake.tg, logger: noopLogger, now: () => now });
  const res = sched.addReminder({ chatId: 7, type: 'interval', scheduleInput: '1h', text: '喝水' });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(sched.setEnabled(res.job.id, false, 7).ok, true);
  assert.equal(sched.list(7)[0]!.enabled, false);
  await sched.tick(now + 2 * 60 * 60 * 1000);
  assert.equal(fake.sent.length, 0);

  assert.equal(sched.setEnabled(res.job.id, true, 7).ok, true);
  const enabled = sched.list(7)[0]!;
  assert.equal(enabled.enabled, true);
  assert.ok(enabled.nextRunAt! > now);

  // chatId 不匹配无法管理
  assert.equal(sched.remove(res.job.id, 999).ok, false);
  assert.equal(sched.setEnabled(res.job.id, false, 999).ok, false);

  // 内容为空/超长/时间无效
  assert.equal(sched.addReminder({ chatId: 7, scheduleInput: '+1m', text: '  ' }).ok, false);
  assert.equal(sched.addReminder({ chatId: 7, scheduleInput: '+1m', text: 'x'.repeat(2001) }).ok, false);
  assert.equal(sched.addReminder({ chatId: 7, scheduleInput: 'bad', text: 'x' }).ok, false);
});

test('ReminderScheduler: 发送失败记录 error 但继续推进', async () => {
  const file = tmpFile();
  const fake = fakeTg();
  const now = 1_700_000_000_000;
  const sched = new ReminderScheduler({ filePath: file, tg: fake.tg, logger: noopLogger, now: () => now });
  const res = sched.addReminder({ chatId: 7, type: 'interval', scheduleInput: '10m', text: '喝水' });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  fake.failNext = true;
  await sched.tick(res.job.nextRunAt!);
  const job = sched.list(7)[0]!;
  assert.equal(job.lastStatus, 'error');
  assert.equal(job.runCount, 1);
  assert.equal(job.enabled, true);
  assert.ok(job.nextRunAt! > now);
});

test('ReminderScheduler: start 时超过 24h 的错过任务跳过并顺延', () => {
  const file = tmpFile();
  const now = 1_700_000_000_000;
  const base: ScheduleJob = {
    id: 'aaa111',
    kind: 'reminder',
    type: 'once',
    schedule: new Date(now - 25 * 3600 * 1000).toISOString(),
    text: '过期提醒',
    chatId: 7,
    enabled: true,
    createdAt: now - 26 * 3600 * 1000,
    nextRunAt: now - 25 * 3600 * 1000,
    runCount: 0,
  };
  const cronJob: ScheduleJob = {
    id: 'bbb222',
    kind: 'reminder',
    type: 'cron',
    schedule: '0 9 * * *',
    text: '每日提醒',
    chatId: 7,
    enabled: true,
    createdAt: now - 30 * 3600 * 1000,
    nextRunAt: now - 25 * 3600 * 1000,
    runCount: 0,
  };
  new ScheduleStore(file).save([base, cronJob]);
  const fake = fakeTg();
  const sched = new ReminderScheduler({ filePath: file, tg: fake.tg, logger: noopLogger, now: () => now });
  sched.start();
  sched.stop();
  const jobs = sched.list(7);
  const once = jobs.find((j) => j.id === 'aaa111')!;
  assert.equal(once.enabled, false);
  assert.equal(once.lastStatus, 'missed');
  const cron = jobs.find((j) => j.id === 'bbb222')!;
  assert.equal(cron.enabled, true);
  assert.equal(cron.lastStatus, 'missed');
  assert.ok(cron.nextRunAt! > now);
  assert.equal(fake.sent.length, 0);
});
