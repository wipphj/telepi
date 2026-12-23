import fs from 'node:fs';
import path from 'node:path';
import type { FileLogger } from './logger.js';
import {
  calculateMessageCost,
  dateKeyShanghai,
  emptyDayCost,
  startOfShanghaiDay,
  type BillingMessage,
  type DayCost,
} from './billing.js';

interface DailyUsageFile {
  updatedAt: string;
  days: Record<string, DayCost>;
}

const KEEP_DAYS = 120;

function addCostToDay(day: DayCost, msg: BillingMessage, now: number): void {
  const cost = calculateMessageCost(msg, now);
  const u = msg.usage!;
  day.cny += cost.cny;
  day.exactCny += cost.exactCny;
  day.estimatedCny += cost.estimatedCny;
  day.turns += 1;
  day.input += u.input ?? 0;
  day.output += u.output ?? 0;
  day.cacheRead += u.cacheRead ?? 0;
  day.cacheWrite += u.cacheWrite ?? 0;
}

/** 每日 RMB 费用累计（usage-daily.json 原子持久化，支持从 session JSONL 重建当天） */
export class DailyUsageStore {
  private readonly filePath: string;
  private readonly tmpPath: string;
  private readonly logger?: FileLogger;
  private days: Record<string, DayCost> = {};
  private loaded = false;

  constructor(filePath: string, logger?: FileLogger) {
    this.filePath = filePath;
    this.tmpPath = `${filePath}.tmp`;
    this.logger = logger;
  }

  load(): void {
    this.loaded = true;
    try {
      if (!fs.existsSync(this.filePath)) {
        this.days = {};
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const data = JSON.parse(raw) as Partial<DailyUsageFile>;
      this.days = data.days && typeof data.days === 'object' ? data.days : {};
    } catch (err) {
      this.days = {};
      this.logger?.log('WARN', 'USAGE_DAILY_LOAD_FAILED', {
        file: this.filePath,
        error: (err as Error).message,
      });
    }
  }

  getDay(dateKey: string): DayCost {
    const d = this.days[dateKey];
    return d ? { ...d } : emptyDayCost();
  }

  getToday(now: number = Date.now()): DayCost {
    return this.getDay(dateKeyShanghai(now));
  }

  /** 记录一批新消息的费用（按消息时间戳归入各自上海日期） */
  recordMessages(messages: readonly BillingMessage[], now: number = Date.now()): DayCost {
    if (!this.loaded) this.load();
    let changed = false;
    for (const msg of messages) {
      if (msg.role !== 'assistant' || !msg.usage) continue;
      const ts = typeof msg.timestamp === 'number' && msg.timestamp > 0 ? msg.timestamp : now;
      const key = dateKeyShanghai(ts);
      this.days[key] ??= emptyDayCost();
      addCostToDay(this.days[key]!, msg, now);
      changed = true;
    }
    if (changed) this.save();
    return this.getToday(now);
  }

  /**
   * 从 session 目录重建当天总费用（扫描当天修改过的 JSONL 文件里当天时间戳的 assistant 消息）。
   * 用于启动时校对/恢复，避免重启丢当天累计。
   */
  reconcileTodayFromSessionDir(sessionDir: string, now: number = Date.now()): DayCost {
    if (!this.loaded) this.load();
    const todayKey = dateKeyShanghai(now);
    const startOfDay = startOfShanghaiDay(now);
    const total = emptyDayCost();

    let files: string[] = [];
    try {
      files = fs.readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'));
    } catch (err) {
      this.logger?.log('WARN', 'USAGE_RECONCILE_READ_DIR_FAILED', {
        dir: sessionDir,
        error: (err as Error).message,
      });
      return this.getToday(now);
    }

    for (const file of files) {
      const full = path.join(sessionDir, file);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs < startOfDay) continue;
        const raw = fs.readFileSync(full, 'utf-8');
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (!parsed || typeof parsed !== 'object') continue;
          const record = parsed as { type?: string; message?: BillingMessage; timestamp?: number };
          const msg = record.message;
          if (!msg || msg.role !== 'assistant' || !msg.usage) continue;
          const ts =
            typeof msg.timestamp === 'number'
              ? msg.timestamp
              : typeof record.timestamp === 'number'
                ? record.timestamp
                : 0;
          if (!ts || dateKeyShanghai(ts) !== todayKey) continue;
          addCostToDay(total, msg, now);
        }
      } catch (err) {
        this.logger?.log('WARN', 'USAGE_RECONCILE_FILE_FAILED', {
          file: full,
          error: (err as Error).message,
        });
      }
    }

    this.days[todayKey] = total;
    this.save();
    this.logger?.log('INFO', 'USAGE_RECONCILED', {
      date: todayKey,
      cny: Number(total.cny.toFixed(4)),
      turns: total.turns,
    });
    return { ...total };
  }

  private save(): void {
    const keys = Object.keys(this.days).sort();
    const days: Record<string, DayCost> = {};
    for (const key of keys.slice(-KEEP_DAYS)) days[key] = this.days[key]!;
    this.days = days;

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify(
      { updatedAt: new Date().toISOString(), days } satisfies DailyUsageFile,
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
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      this.logger?.log('ERROR', 'USAGE_DAILY_SAVE_FAILED', {
        file: this.filePath,
        error: (err as Error).message,
      });
    }
  }
}
