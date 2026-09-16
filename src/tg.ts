import type { FileLogger } from './logger.js';

const TG_API_BASE = 'https://api.telegram.org/bot';
export const TG_MAX_TEXT = 4096;

export class TgFatalError extends Error {}
export class TgConflictError extends Error {}

export interface TgMessage {
  message_id: number;
  chat: { id: number };
  text?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

interface CallOptions {
  timeoutMs: number;
  retries: number;
  baseDelayMs: number;
}

interface TgOk {
  ok: true;
  status: number;
  result: unknown;
}

interface TgFail {
  ok: false;
  status: number;
  error: string;
}

type TgResult = TgOk | TgFail;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 截断且不切断 UTF-16 代理对 */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = s.slice(0, max);
  const code = cut.charCodeAt(cut.length - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/** 按 max 分片，优先在换行处切 */
export function splitText(text: string, max = TG_MAX_TEXT): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = max;
    const nl = rest.lastIndexOf('\n', max - 1);
    if (nl > max * 0.5) cut = nl + 1;
    let piece = rest.slice(0, cut);
    rest = rest.slice(cut);
    const code = piece.charCodeAt(piece.length - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      // 高代理项被切断：挪回 rest 开头，保证 emoji 完整
      piece = piece.slice(0, -1);
      rest = String.fromCharCode(code) + rest;
    }
    parts.push(piece);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

export class TelegramClient {
  private readonly token: string;
  private readonly logger: FileLogger;
  /** 编辑请求串行队列：Telegram 对同一条消息的并发编辑会冲突 */
  private editTail: Promise<void> = Promise.resolve();

  constructor(token: string, logger: FileLogger) {
    this.token = token;
    this.logger = logger;
  }

  private url(method: string): string {
    return `${TG_API_BASE}${this.token}/${method}`;
  }

  /**
   * 统一请求封装：超时 + 429（按 retry_after 退避，≥2s 防忙等）+ 5xx/网络错误指数退避。
   * 401/409 直接抛出致命错误。
   */
  private async call(
    method: string,
    params: Record<string, unknown>,
    opts: CallOptions
  ): Promise<TgResult> {
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        const res = await fetch(this.url(method), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(opts.timeoutMs),
        });

        if (res.status === 401) {
          throw new TgFatalError(`HTTP 401: bot token 无效 (${method})`);
        }
        if (res.status === 409) {
          throw new TgConflictError(`HTTP 409: 已有另一个 getUpdates 轮询实例在运行 (${method})`);
        }
        if (res.status === 429) {
          const data = (await res.json().catch(() => ({}))) as {
            parameters?: { retry_after?: number };
          };
          const retryAfter = Math.min(Math.max(Number(data.parameters?.retry_after) || 0, 2), 60);
          this.logger.log('WARN', 'TG_RATE_LIMITED', { method, retryAfterSec: retryAfter });
          await sleep(retryAfter * 1000);
          continue;
        }
        if (res.status >= 500) {
          if (attempt > opts.retries) {
            throw new Error(`HTTP ${res.status} after ${attempt} attempts (${method})`);
          }
          await sleep(opts.baseDelayMs * 2 ** (attempt - 1));
          continue;
        }

        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          description?: string;
          result?: unknown;
        };
        if (data.ok) return { ok: true, status: res.status, result: data.result };
        return { ok: false, status: res.status, error: data.description ?? 'unknown error' };
      } catch (err) {
        const e = err as Error;
        const isAbort = e.name === 'TimeoutError' || e.name === 'AbortError';
        const isNet = e.message.includes('fetch failed') || e.message.includes('ECONNRESET');
        if ((isAbort || isNet) && attempt <= opts.retries) {
          await sleep(opts.baseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        throw err;
      }
    }
  }

  /** 编辑串行入队 */
  private enqueueEdit(task: () => Promise<boolean>): Promise<boolean> {
    const run = this.editTail.then(task);
    this.editTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async getMe(): Promise<{ username?: string; id?: number }> {
    const r = await this.call('getMe', {}, { timeoutMs: 10000, retries: 3, baseDelayMs: 1000 });
    if (!r.ok) throw new Error(`getMe failed: ${r.error}`);
    const me = r.result as { username?: string; id?: number };
    return me;
  }

  /** 注册 bot 命令菜单（setMyCommands）。失败仅告警，不致命。 */
  async setMyCommands(commands: Array<{ command: string; description: string }>): Promise<void> {
    try {
      const r = await this.call(
        'setMyCommands',
        { commands },
        { timeoutMs: 10000, retries: 2, baseDelayMs: 1000 }
      );
      if (!r.ok) {
        this.logger.log('WARN', 'TG_SET_COMMANDS_FAILED', { error: r.error });
      }
    } catch (err) {
      this.logger.log('WARN', 'TG_SET_COMMANDS_ERROR', { error: (err as Error).message });
    }
  }

  async getUpdates(offset: number, timeoutSec: number): Promise<TgUpdate[]> {
    const r = await this.call(
      'getUpdates',
      { offset, timeout: timeoutSec, allowed_updates: ['message'] },
      { timeoutMs: (timeoutSec + 20) * 1000, retries: 2, baseDelayMs: 2000 }
    );
    if (!r.ok) throw new Error(`getUpdates failed: ${r.error}`);
    return (r.result as TgUpdate[]) ?? [];
  }

  /** 发送消息；返回 message_id 或 null（失败） */
  async sendMessage(chatId: number, text: string, parseMode: string | null): Promise<number | null> {
    try {
      const body: Record<string, unknown> = { chat_id: chatId, text };
      if (parseMode) body.parse_mode = parseMode;
      const r = await this.call('sendMessage', body, { timeoutMs: 15000, retries: 2, baseDelayMs: 1000 });
      if (!r.ok) {
        this.logger.log('WARN', 'TG_SEND_FAILED', { chatId, error: r.error, textLen: text.length });
        return null;
      }
      return (r.result as { message_id: number }).message_id;
    } catch (err) {
      this.logger.log('ERROR', 'TG_SEND_ERROR', { chatId, error: (err as Error).message });
      return null;
    }
  }

  /** 编辑消息（串行队列，吞掉 "message is not modified" 噪声） */
  async editMessageText(chatId: number, msgId: number, text: string, parseMode: string | null): Promise<boolean> {
    const task = async (): Promise<boolean> => {
      try {
        const body: Record<string, unknown> = { chat_id: chatId, message_id: msgId, text };
        if (parseMode) body.parse_mode = parseMode;
        const r = await this.call('editMessageText', body, { timeoutMs: 15000, retries: 1, baseDelayMs: 1000 });
        if (!r.ok) {
          if (/not modified/i.test(r.error)) return true; // 内容未变化，视为成功
          this.logger.log('WARN', 'TG_EDIT_FAILED', { msgId, error: r.error });
          return false;
        }
        return true;
      } catch (err) {
        this.logger.log('ERROR', 'TG_EDIT_ERROR', { msgId, error: (err as Error).message });
        return false;
      }
    };
    return this.enqueueEdit(task);
  }

  async deleteMessage(chatId: number, msgId: number): Promise<void> {
    try {
      await this.call('deleteMessage', { chat_id: chatId, message_id: msgId }, { timeoutMs: 10000, retries: 1, baseDelayMs: 1000 });
    } catch (err) {
      this.logger.log('WARN', 'TG_DELETE_FAILED', { msgId, error: (err as Error).message });
    }
  }

  /**
   * 长文本发送：先尝试整条 Markdown，失败则整条按纯文本分片重发。
   * 返回是否成功。
   */
  async sendLongText(chatId: number, text: string): Promise<boolean> {
    if (!text) text = '（无文本输出）';
    if (text.length <= TG_MAX_TEXT) {
      const id = await this.sendMessage(chatId, text, 'Markdown');
      if (id !== null) return true;
      const id2 = await this.sendMessage(chatId, text, null);
      return id2 !== null;
    }
    // 长文本：纯文本分片（跨片 Markdown 语法会被截断，不安全）
    const chunks = splitText(text);
    let allOk = true;
    for (const c of chunks) {
      const id = await this.sendMessage(chatId, c, null);
      if (id === null) allOk = false;
    }
    return allOk;
  }
}
