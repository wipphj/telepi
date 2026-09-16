import 'dotenv/config';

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
}

function parseIntEnv(name: string, def: number): number {
  const raw = process.env[name];
  if (!raw) return def;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n <= 0) return def;
  return n;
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
  };
}
