import crypto from 'node:crypto';
import type { FileLogger } from './logger.js';
import type { TelegramClient } from './tg.js';
import {
  MISSED_GRACE_MS,
  MAX_REMINDER_TEXT,
  ScheduleStore,
  buildReminderJob,
  computeNextCronRun,
  describeJob,
  formatShanghaiTime,
  parseScheduleInput,
  type ScheduleJob,
  type ScheduleType,
} from './schedules.js';

export interface ReminderSchedulerOptions {
  filePath: string;
  tg: TelegramClient;
  logger: FileLogger;
  now?: () => number;
  graceMs?: number;
}

export interface AddReminderInput {
  chatId: number;
  scheduleInput: string;
  type?: ScheduleType;
  text: string;
  name?: string;
}

export type AddReminderResult =
  | { ok: true; job: ScheduleJob }
  | { ok: false; error: string };

const MAX_JOBS = 200;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export function formatJobLine(job: ScheduleJob): string {
  const status = job.enabled ? '✅' : job.lastStatus === 'missed' ? '⏹错过' : '⏸';
  const parts = [
    `[${job.id}] ${status}`,
    describeJob(job),
    job.text,
    job.nextRunAt !== null && job.enabled ? `下次 ${formatShanghaiTime(job.nextRunAt)}` : '',
    job.runCount > 0 ? `已触发 ${job.runCount} 次` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

/**
 * telepi 内置提醒调度器：
 * - reminder 型任务到点直接 tg.sendMessage，不调用模型（0 token）
 * - 持久化到 schedules.json，重启恢复；错过的提醒 24h 内补发并标注「延迟提醒」
 * - 支持 once / interval / cron（Asia/Shanghai）
 */
export class ReminderScheduler {
  private readonly filePath: string;
  private readonly store: ScheduleStore;
  private readonly tg: TelegramClient;
  private readonly logger: FileLogger;
  private readonly now: () => number;
  private readonly graceMs: number;
  private jobs: ScheduleJob[] = [];
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private ticking = false;
  private loaded = false;

  constructor(options: ReminderSchedulerOptions) {
    this.filePath = options.filePath;
    this.store = new ScheduleStore(options.filePath);
    this.tg = options.tg;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.graceMs = options.graceMs ?? MISSED_GRACE_MS;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    try {
      this.jobs = this.store.load();
      this.loaded = true;
    } catch (err) {
      this.jobs = [];
      this.logger.log('ERROR', 'SCHEDULE_STORE_LOAD_FAILED', {
        file: this.filePath,
        error: (err as Error).message,
      });
    } finally {
      this.loaded = true;
    }

    const now = this.now();
    const changed = this.reconcileMissed(now);
    if (changed) this.persist();
    this.arm(now);
    if (this.jobs.some((j) => j.enabled && j.nextRunAt !== null && j.nextRunAt <= now)) {
      void this.tick();
    }
    this.logger.log('INFO', 'SCHEDULER_STARTED', {
      jobs: this.jobs.length,
      enabled: this.jobs.filter((j) => j.enabled).length,
    });
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  list(chatId?: number): ScheduleJob[] {
    const filtered =
      chatId === undefined ? this.jobs : this.jobs.filter((j) => j.chatId === chatId);
    return [...filtered].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER);
    });
  }

  get(id: string, chatId?: number): ScheduleJob | undefined {
    return this.jobs.find((j) => j.id === id && (chatId === undefined || j.chatId === chatId));
  }

  addReminder(input: AddReminderInput): AddReminderResult {
    const text = input.text.trim();
    if (!text) return { ok: false, error: '提醒内容不能为空' };
    if (text.length > MAX_REMINDER_TEXT) {
      return { ok: false, error: `提醒内容过长（上限 ${MAX_REMINDER_TEXT} 字）` };
    }
    if (this.jobs.length >= MAX_JOBS) {
      return { ok: false, error: `定时提醒数量已达上限（${MAX_JOBS}）` };
    }
    const now = this.now();
    const parsed = parseScheduleInput(input.scheduleInput, input.type, now);
    if (!parsed.ok) return parsed;

    let id = '';
    do {
      id = crypto.randomBytes(3).toString('hex');
    } while (this.jobs.some((j) => j.id === id));

    const job = buildReminderJob({
      id,
      chatId: input.chatId,
      schedule: parsed,
      text,
      name: input.name,
      now,
    });
    this.jobs.push(job);
    this.persist();
    this.arm(now);
    this.logger.log('INFO', 'SCHEDULE_ADDED', {
      id: job.id,
      chatId: job.chatId,
      type: job.type,
      schedule: job.schedule,
      nextRunAt: job.nextRunAt,
    });
    return { ok: true, job };
  }

  remove(id: string, chatId?: number): { ok: boolean; error?: string; job?: ScheduleJob } {
    const idx = this.jobs.findIndex(
      (j) => j.id === id && (chatId === undefined || j.chatId === chatId)
    );
    if (idx < 0) return { ok: false, error: `未找到定时提醒 ${id}` };
    const [job] = this.jobs.splice(idx, 1);
    this.persist();
    this.arm(this.now());
    this.logger.log('INFO', 'SCHEDULE_REMOVED', { id, chatId: job?.chatId });
    return { ok: true, job };
  }

  setEnabled(id: string, enabled: boolean, chatId?: number): { ok: boolean; error?: string; job?: ScheduleJob } {
    const job = this.get(id, chatId);
    if (!job) return { ok: false, error: `未找到定时提醒 ${id}` };
    if (enabled) {
      const now = this.now();
      if (job.type === 'once') {
        if (job.nextRunAt === null || job.nextRunAt <= now) {
          return { ok: false, error: '一次性提醒已过期或已完成，无法重新启用' };
        }
      } else if (job.nextRunAt === null || job.nextRunAt <= now) {
        job.nextRunAt =
          job.type === 'interval'
            ? now + (job.intervalMs ?? 60_000)
            : computeNextCronRun(job.schedule, now);
      }
    }
    job.enabled = enabled;
    this.persist();
    this.arm(this.now());
    this.logger.log('INFO', enabled ? 'SCHEDULE_ENABLED' : 'SCHEDULE_DISABLED', { id });
    return { ok: true, job };
  }

  /** 处理所有到期任务；测试可直接调用（指定 now），生产由定时器调用 */
  async tick(now: number = this.now()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = this.jobs
        .filter((j) => j.enabled && j.nextRunAt !== null && j.nextRunAt <= now)
        .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));

      let changed = false;
      for (const job of due) {
        if (!this.jobs.includes(job) || !job.enabled || job.nextRunAt === null) continue;
        const scheduledAt = job.nextRunAt;
        const delayed = now - scheduledAt > 60_000;
        const message = delayed
          ? `⏰ 延迟提醒：${job.text}（原定 ${formatShanghaiTime(scheduledAt)}）`
          : `⏰ 提醒：${job.text}`;

        let status: 'sent' | 'error' = 'sent';
        try {
          const sentId = await this.tg.sendMessage(job.chatId, message, null);
          if (sentId === null) throw new Error('sendMessage 返回失败');
        } catch (err) {
          status = 'error';
          this.logger.log('ERROR', 'SCHEDULE_FIRE_FAILED', {
            id: job.id,
            chatId: job.chatId,
            error: (err as Error).message,
          });
        }

        job.lastRunAt = now;
        job.lastStatus = status;
        job.runCount += 1;
        if (job.type === 'once') {
          job.enabled = false;
          job.nextRunAt = null;
        } else if (job.type === 'interval') {
          job.nextRunAt = now + (job.intervalMs ?? 60_000);
        } else {
          job.nextRunAt = computeNextCronRun(job.schedule, now);
          if (job.nextRunAt === null) job.enabled = false;
        }
        this.logger.log('INFO', 'SCHEDULE_FIRED', {
          id: job.id,
          chatId: job.chatId,
          type: job.type,
          status,
          delayed,
        });
        changed = true;
      }
      if (changed) this.persist();
    } finally {
      this.ticking = false;
      this.arm(this.now());
    }
  }

  /** 启动时处理错过的任务：宽限期内保留补发，超期跳过并顺延 */
  private reconcileMissed(now: number): boolean {
    let changed = false;
    for (const job of this.jobs) {
      if (!job.enabled) continue;
      if (job.nextRunAt === null) {
        if (job.type !== 'once') {
          job.nextRunAt =
            job.type === 'interval'
              ? now + (job.intervalMs ?? 60_000)
              : computeNextCronRun(job.schedule, now);
          changed = true;
        }
        continue;
      }
      if (job.nextRunAt > now) continue;
      const overdue = now - job.nextRunAt;
      if (overdue <= this.graceMs) continue; // 留给 tick 补发（会标注延迟提醒）
      if (job.type === 'once') {
        job.enabled = false;
        job.nextRunAt = null;
        job.lastStatus = 'missed';
      } else if (job.type === 'interval') {
        const interval = job.intervalMs ?? 60_000;
        const steps = Math.floor(overdue / interval) + 1;
        job.nextRunAt = job.nextRunAt + steps * interval;
        job.lastStatus = 'missed';
      } else {
        job.nextRunAt = computeNextCronRun(job.schedule, now);
        job.lastStatus = 'missed';
        if (job.nextRunAt === null) job.enabled = false;
      }
      this.logger.log('WARN', 'SCHEDULE_MISSED_SKIPPED', {
        id: job.id,
        overdueMs: overdue,
        nextRunAt: job.nextRunAt,
      });
      changed = true;
    }
    return changed;
  }

  private persist(): void {
    try {
      this.store.save(this.jobs);
    } catch (err) {
      this.logger.log('ERROR', 'SCHEDULE_STORE_SAVE_FAILED', {
        file: this.filePath,
        error: (err as Error).message,
      });
    }
  }

  private arm(now: number): void {
    if (!this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    let earliest: number | null = null;
    for (const job of this.jobs) {
      if (!job.enabled || job.nextRunAt === null) continue;
      if (earliest === null || job.nextRunAt < earliest) earliest = job.nextRunAt;
    }
    if (earliest === null) return;
    const delay = Math.min(Math.max(0, earliest - now), MAX_TIMER_DELAY_MS);
    this.timer = setTimeout(() => {
      void this.tick();
    }, delay);
    this.timer.unref?.();
  }
}
