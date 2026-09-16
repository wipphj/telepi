import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

interface LogEntry {
  timestamp: string;
  level: LogLevel;
  event: string;
  [k: string]: unknown;
}

/**
 * 按天分文件的审计日志，默认保留 7 天。
 * 同步写盘（appendFileSync）：崩溃前审计记录不丢。
 */
export class FileLogger {
  private readonly logDir: string;
  private readonly retentionDays: number;

  constructor(logDir: string, retentionDays: number) {
    this.logDir = logDir;
    this.retentionDays = retentionDays;
    fs.mkdirSync(logDir, { recursive: true });
    this.cleanOldLogs();
  }

  private todayPath(): string {
    const d = new Date().toISOString().split('T')[0];
    return path.join(this.logDir, `audit-${d}.log`);
  }

  log(level: LogLevel, event: string, extra: Record<string, unknown> = {}): void {
    const entry: LogEntry = { timestamp: new Date().toISOString(), level, event, ...extra };
    const line = JSON.stringify(entry) + '\n';

    const color =
      level === 'FATAL' || level === 'ERROR' ? '\x1b[31m' : level === 'WARN' ? '\x1b[33m' : '\x1b[32m';
    const extraStr = Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : '';
    console.log(`${color}[${entry.timestamp}] [${level}] ${event}${extraStr}\x1b[0m`);

    try {
      fs.appendFileSync(this.todayPath(), line, 'utf-8');
    } catch (err) {
      // 磁盘满/权限问题时至少让错误可见
      console.error(`[LOGGER] append failed: ${(err as Error).message}`);
    }
  }

  cleanOldLogs(): void {
    try {
      const maxAgeMs = this.retentionDays * 24 * 60 * 60 * 1000;
      const now = Date.now();
      for (const f of fs.readdirSync(this.logDir)) {
        if (!f.startsWith('audit-') || !f.endsWith('.log')) continue;
        const p = path.join(this.logDir, f);
        try {
          const st = fs.statSync(p);
          if (now - st.mtimeMs > maxAgeMs) fs.unlinkSync(p);
        } catch {
          /* 单文件错误忽略 */
        }
      }
    } catch {
      /* 目录错误忽略 */
    }
  }
}
