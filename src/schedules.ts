import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Cron } from 'croner';

export const SCHEDULE_TZ = 'Asia/Shanghai';
/** 停机错过的提醒在此时长内补发（超过则跳过） */
export const MISSED_GRACE_MS = 24 * 60 * 60 * 1000;
export const MAX_REMINDER_TEXT = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ScheduleType = 'once' | 'interval' | 'cron';

export interface ScheduleJob {
  id: string;
  /** 目前只有 reminder（到点直接发文本，不调用模型） */
  kind: 'reminder';
  type: ScheduleType;
  /** once: ISO 时间；interval: 原始时长；cron: 5/6 字段表达式 */
  schedule: string;
  /** 定时提醒内容 */
  text: string;
  name?: string;
  chatId: number;
  enabled: boolean;
  createdAt: number;
  /** 下次触发时间（epoch ms）；一次性任务完成后为 null */
  nextRunAt: number | null;
  lastRunAt?: number;
  lastStatus?: 'sent' | 'error' | 'missed';
  runCount: number;
  intervalMs?: number;
}

export type ParsedSchedule =
  | { ok: true; type: ScheduleType; schedule: string; nextRunAt: number; intervalMs?: number }
  | { ok: false; error: string };

const DURATION_RE = /^(\d+)\s*(s|m|h|d|w)$/i;
const DURATION_MS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

/** 解析时长 token（30m / 2h / 1d），返回毫秒；无效返回 null */
export function parseDurationMs(input: string): number | null {
  const m = DURATION_RE.exec(input.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (!Number.isFinite(n) || n <= 0) return null;
  return n * (DURATION_MS[unit] ?? 0);
}

/** 格式化毫秒间隔为简短可读文本（如 30m / 2h） */
export function formatInterval(ms: number): string {
  if (ms % DURATION_MS.w! === 0) return `${ms / DURATION_MS.w!}w`;
  if (ms % DURATION_MS.d! === 0) return `${ms / DURATION_MS.d!}d`;
  if (ms % DURATION_MS.h! === 0) return `${ms / DURATION_MS.h!}h`;
  if (ms % DURATION_MS.m! === 0) return `${ms / DURATION_MS.m!}m`;
  return `${Math.round(ms / 1000)}s`;
}

/**
 * 解析不带时区的日期时间，按 Asia/Shanghai（UTC+8）解释。
 * 支持 `YYYY-MM-DD HH:mm[:ss]` / `YYYY-MM-DDTHH:mm[:ss]` / `YYYY-MM-DD`。
 */
export function parseShanghaiDateTime(input: string): number | null {
  const s = input.trim();
  if (!s) return null;
  // 带显式时区（Z / +08:00）直接交给 Date.parse
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? 0);
  const minute = Number(m[5] ?? 0);
  const second = Number(m[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  // 拒绝 2026-02-31 这种被 Date 进位的日期（先按日期本身校验，不受 -8h 时区偏移影响）
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return Date.UTC(year, month - 1, day, hour - 8, minute, second);
}

function isCronLike(input: string): boolean {
  const parts = input.trim().split(/\s+/);
  return (parts.length === 5 || parts.length === 6) && parts.every((p) => /^[\d*/?,LW#-]+$/.test(p));
}

/**
 * croner 本身不支持 L-1（倒数第二天），这里扩展支持 day-of-month 的 `L-N`（N=1..27）：
 * 把 `L-N` 改写成 `L` 计算月末，再向前偏移 N 天。
 */
export function normalizeCronExpression(
  expression: string
): { ok: true; base: string; offsetDays: number } | { ok: false } {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return { ok: false };
  const dayIndex = fields.length === 5 ? 2 : 3;
  const dayField = fields[dayIndex] ?? '';
  const m = /^L-(\d{1,2})$/i.exec(dayField);
  if (!m) return { ok: true, base: expression.trim(), offsetDays: 0 };
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 1 || n > 27) return { ok: false };
  fields[dayIndex] = 'L';
  return { ok: true, base: fields.join(' '), offsetDays: -n };
}

export function computeNextCronRun(expression: string, afterMs: number): number | null {
  const norm = normalizeCronExpression(expression);
  if (!norm.ok) return null;
  const validation = Cron.validate(norm.base, { timezone: SCHEDULE_TZ });
  if (!validation.valid) return null;
  const cron = new Cron(norm.base, { timezone: SCHEDULE_TZ, paused: true });
  if (norm.offsetDays === 0) {
    const next = cron.nextRun(new Date(afterMs));
    return next ? next.getTime() : null;
  }
  // 先在偏移后的基准时间之后找月末，再向前偏移 N 天，保证结果 > afterMs
  const shift = Math.abs(norm.offsetDays) * DAY_MS;
  const baseNext = cron.nextRun(new Date(afterMs + shift));
  if (!baseNext) return null;
  const result = baseNext.getTime() + norm.offsetDays * DAY_MS;
  return result > afterMs ? result : null;
}

export function parseScheduleInput(
  input: string,
  typeHint: ScheduleType | undefined,
  now: number = Date.now()
): ParsedSchedule {
  const raw = input.trim();
  if (!raw) return { ok: false, error: 'schedule 不能为空' };

  // 明确指定 cron，或看起来像 cron 表达式
  if (typeHint === 'cron' || (typeHint === undefined && isCronLike(raw))) {
    const norm = normalizeCronExpression(raw);
    if (!norm.ok) return { ok: false, error: `无效的 cron 表达式：${raw}` };
    const validation = Cron.validate(norm.base, { timezone: SCHEDULE_TZ });
    if (!validation.valid) return { ok: false, error: `无效的 cron 表达式：${validation.message}` };
    const next = computeNextCronRun(raw, now);
    if (next === null) return { ok: false, error: 'cron 表达式没有下一次触发时间' };
    return { ok: true, type: 'cron', schedule: raw, nextRunAt: next };
  }

  // 纯时长 / +相对时间
  const relative = raw.startsWith('+');
  const durationToken = relative ? raw.slice(1).trim() : raw;
  const durationMs = parseDurationMs(durationToken);
  if (durationMs !== null) {
    if (typeHint === 'interval') {
      return { ok: true, type: 'interval', schedule: raw, nextRunAt: now + durationMs, intervalMs: durationMs };
    }
    return { ok: true, type: 'once', schedule: new Date(now + durationMs).toISOString(), nextRunAt: now + durationMs };
  }
  if (relative) return { ok: false, error: `无法解析相对时间：${raw}` };

  if (typeHint === 'interval') {
    return { ok: false, error: `无法解析间隔：${raw}（示例：30m / 2h / 1d）` };
  }

  // ISO / 本地日期时间
  const at = parseShanghaiDateTime(raw);
  if (at !== null) {
    if (at <= now) return { ok: false, error: `时间已过去：${raw}` };
    return { ok: true, type: 'once', schedule: new Date(at).toISOString(), nextRunAt: at };
  }

  return {
    ok: false,
    error: `无法解析 schedule：${raw}（支持 cron 5 字段、+10m、2026-12-31 09:00、或 type=interval + 30m）`,
  };
}

export function formatShanghaiTime(ms: number): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: SCHEDULE_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/** 把常见的 cron 表达式翻译成可读描述；未识别则回退原始 cron */
export function describeCron(expression: string): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length === 5) {
    const [minute, hour, dom, mon, dow] = fields as [string, string, string, string, string];
    const hhmm = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
    if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && mon === '*') {
      if (dom === '*' && dow === '*') return `每天 ${hhmm}`;
      if (dom === '*' && dow === '1-5') return `工作日 ${hhmm}`;
      if (/^\d+$/.test(dom) && dow === '*') return `每月${Number(dom)}号 ${hhmm}`;
      if (/^L$/i.test(dom) && dow === '*') return `每月最后一天 ${hhmm}`;
      const lMinus = /^L-(\d{1,2})$/i.exec(dom);
      if (lMinus && dow === '*') return `每月倒数第${Number(lMinus[1]) + 1}天 ${hhmm}`;
    }
  }
  return `cron ${expression}`;
}

export function describeJob(job: ScheduleJob): string {
  if (job.type === 'cron') return describeCron(job.schedule);
  if (job.type === 'interval') return `每隔 ${formatInterval(job.intervalMs ?? 0)}`;
  return `一次性 ${job.nextRunAt !== null ? formatShanghaiTime(job.nextRunAt) : formatShanghaiTime(job.lastRunAt ?? job.createdAt)}`;
}

export function buildReminderJob(params: {
  id?: string;
  chatId: number;
  schedule: ParsedSchedule & { ok: true };
  text: string;
  name?: string;
  now?: number;
}): ScheduleJob {
  const now = params.now ?? Date.now();
  const job: ScheduleJob = {
    id: params.id ?? crypto.randomBytes(3).toString('hex'),
    kind: 'reminder',
    type: params.schedule.type,
    schedule: params.schedule.schedule,
    text: params.text,
    chatId: params.chatId,
    enabled: true,
    createdAt: now,
    nextRunAt: params.schedule.nextRunAt,
    runCount: 0,
  };
  if (params.name?.trim()) job.name = params.name.trim();
  if (params.schedule.type === 'interval') job.intervalMs = params.schedule.intervalMs;
  return job;
}

export interface ScheduleFile {
  updatedAt: string;
  jobs: ScheduleJob[];
}

/** schedules.json 原子持久化（tmp + fsync + rename），模式同 StateStore */
export class ScheduleStore {
  private readonly filePath: string;
  private readonly tmpPath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.tmpPath = `${filePath}.tmp`;
  }

  load(): ScheduleJob[] {
    if (!fs.existsSync(this.filePath)) return [];
    const raw = fs.readFileSync(this.filePath, 'utf-8');
    const data = JSON.parse(raw) as Partial<ScheduleFile>;
    if (!Array.isArray(data.jobs)) throw new Error('schedules.json 格式错误：缺少 jobs 数组');
    const jobs: ScheduleJob[] = [];
    for (const item of data.jobs) {
      if (!item || typeof item !== 'object') continue;
      const j = item as ScheduleJob;
      if (
        typeof j.id !== 'string' ||
        typeof j.chatId !== 'number' ||
        typeof j.text !== 'string' ||
        (j.type !== 'once' && j.type !== 'interval' && j.type !== 'cron') ||
        typeof j.enabled !== 'boolean' ||
        typeof j.createdAt !== 'number'
      ) {
        continue;
      }
      jobs.push({
        ...j,
        kind: 'reminder',
        runCount: typeof j.runCount === 'number' ? j.runCount : 0,
        nextRunAt: typeof j.nextRunAt === 'number' ? j.nextRunAt : null,
      });
    }
    return jobs;
  }

  save(jobs: readonly ScheduleJob[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify(
      { updatedAt: new Date().toISOString(), jobs: [...jobs] } satisfies ScheduleFile,
      null,
      2
    );
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.tmpPath, 'w');
      fs.writeFileSync(fd, payload, 'utf-8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(this.tmpPath, this.filePath);
      try {
        const dirFd = fs.openSync(path.dirname(this.filePath), 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        /* 某些文件系统不支持目录 fsync */
      }
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      throw new Error(`schedules save failed: ${(err as Error).message}`);
    }
  }
}
