import 'dotenv/config';
import path from 'node:path';
import type { ApprovalMode } from './approval.js';

export interface Config {
  botToken: string;
  /** 允许驱动的 chat id 集合。为空 = 拒绝所有（fail-safe） */
  allowedChatIds: ReadonlySet<number>;
  logRetentionDays: number;
  pollTimeoutSec: number;
  logDir: string;
  stateFile: string;
  pidFile: string;
  cwd: string;
  /** send_file 允许发送的 out 目录（cwd 本身也允许） */
  outDir: string;
  /** 入站附件临时保存目录 */
  inboundDir: string;
  /** 工具调用审批模式：off / dangerous / all */
  approvalMode: ApprovalMode;
  /** write/edit 免审批的额外目录（cwd 始终允许） */
  approvalWriteRoots: readonly string[];
  /** 审批等待超时（毫秒），超时自动拒绝 */
  approvalTimeoutMs: number;
  /** 定时提醒持久化文件 */
  scheduleFile: string;
  /** 每日 RMB 费用累计文件 */
  usageDailyFile: string;
  /** Web/TG 指令执行记录（JSONL），用于 Web 端刷新后仍可看到 /status 等输出 */
  commandLogFile: string;
  /** 按消息复杂度自动选择思考级别（THINKING_AUTO=1 开启） */
  thinkingAuto: boolean;
  /** 是否启用内置 Web 渠道（WEB_ENABLED=1，默认关闭，不启动 HTTP 服务） */
  webEnabled: boolean;
  /** 内置 Web 渠道监听地址（默认仅 127.0.0.1） */
  webHost: string;
  /** 内置 Web 渠道端口 */
  webPort: number;
  /** Web 渠道访问 token（为空则不启动 Web 渠道） */
  webToken: string;
}

function parseIntEnv(name: string, def: number): number {
  const raw = process.env[name];
  if (!raw) return def;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n <= 0) return def;
  return n;
}

function parseRootList(raw: string | undefined, base: string, defaults: readonly string[]): string[] {
  const value = (raw ?? '').trim();
  const parts = (value ? value.split(',') : [...defaults]).map((p) => p.trim()).filter(Boolean);
  return parts.map((p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(base, p)));
}

function parseApprovalMode(raw: string | undefined): ApprovalMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'off' || v === 'all' || v === 'dangerous') return v;
  return 'dangerous';
}

export function loadConfig(projectRoot: string): Config {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!botToken) {
    throw new Error(
      'TELEGRAM_BOT_TOKEN 未设置。请在 .env 中配置 BotFather 提供的 token（参考 .env.example）。'
    );
  }

  const allowedRaw = (process.env.ALLOWED_CHAT_IDS ?? '').trim();
  const allowedChatIds = new Set<number>();
  if (allowedRaw) {
    for (const part of allowedRaw.split(',')) {
      const id = Number(part.trim());
      if (Number.isInteger(id) && id !== 0) allowedChatIds.add(id);
    }
  }
  if (allowedChatIds.size === 0) {
    throw new Error(
      'ALLOWED_CHAT_IDS 未配置：为安全起见，拒绝所有 chat。请把允许的 chat id 用逗号分隔写入 .env。'
    );
  }

  return {
    botToken,
    allowedChatIds,
    logRetentionDays: parseIntEnv('LOG_RETENTION_DAYS', 7),
    pollTimeoutSec: parseIntEnv('POLL_TIMEOUT_SEC', 20),
    logDir: `${projectRoot}/logs`,
    stateFile: `${projectRoot}/state.json`,
    pidFile: `${projectRoot}/telepi.pid`,
    cwd: projectRoot,
    outDir: (process.env.OUT_DIR ?? '').trim() || `${projectRoot}/out`,
    inboundDir: (process.env.INBOUND_DIR ?? '').trim() || `${projectRoot}/tmp/inbound`,
    approvalMode: parseApprovalMode(process.env.APPROVAL_MODE),
    approvalWriteRoots: parseRootList(process.env.APPROVAL_WRITE_ROOTS, projectRoot, [
      path.resolve(projectRoot, '..'),
      '/tmp',
    ]),
    approvalTimeoutMs: parseIntEnv('APPROVAL_TIMEOUT_SEC', 120) * 1000,
    scheduleFile: (process.env.SCHEDULE_FILE ?? '').trim() || `${projectRoot}/schedules.json`,
    usageDailyFile: (process.env.USAGE_DAILY_FILE ?? '').trim() || `${projectRoot}/usage-daily.json`,
    commandLogFile: (process.env.COMMAND_LOG_FILE ?? '').trim() || `${projectRoot}/commands.jsonl`,
    thinkingAuto: /^(1|true|yes|on)$/i.test((process.env.THINKING_AUTO ?? '').trim()),
    webEnabled: /^(1|true|yes|on)$/i.test((process.env.WEB_ENABLED ?? '').trim()),
    webHost: (process.env.WEB_HOST ?? '').trim() || '127.0.0.1',
    webPort: parseIntEnv('WEB_PORT', 8787),
    webToken: (process.env.WEB_TOKEN ?? '').trim(),
  };
}
