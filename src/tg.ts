import fs from 'node:fs';
import path from 'node:path';
import type { FileLogger } from './logger.js';
import { TG_MAX_UPLOAD_BYTES, formatBytes, truncate } from './attachments.js';
export { truncate };

const TG_API_BASE = 'https://api.telegram.org/bot';
const TG_FILE_API_BASE = 'https://api.telegram.org/file/bot';
export const TG_MAX_TEXT = 4096;
export const TG_MAX_CAPTION = 1024;

export class TgFatalError extends Error {}
export class TgConflictError extends Error {}

export interface TgPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TgDocument {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number };
  text?: string;
  caption?: string;
  media_group_id?: string;
  photo?: TgPhotoSize[];
  document?: TgDocument;
}

export interface TgFile {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_path?: string;
}

export interface TgCallbackQuery {
  id: string;
  from?: { id: number };
  data?: string;
  message?: { message_id: number; chat: { id: number } };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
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
  private async request(
    method: string,
    makeInit: () => RequestInit,
    opts: CallOptions
  ): Promise<TgResult> {
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        const res = await fetch(this.url(method), {
          method: 'POST',
          ...makeInit(),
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

  private call(
    method: string,
    params: Record<string, unknown>,
    opts: CallOptions
  ): Promise<TgResult> {
    return this.request(
      method,
      () => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) }),
      opts
    );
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
    // 不同 scope 的命令会覆盖 default（历史版本可能只写过 all_private_chats），因此全部同步
    const scopes: Array<Record<string, unknown> | undefined> = [
      undefined,
      { type: 'all_private_chats' },
      { type: 'all_group_chats' },
      { type: 'all_chat_administrators' },
    ];
    for (const scope of scopes) {
      try {
        const params: Record<string, unknown> = { commands };
        if (scope) params.scope = scope;
        const r = await this.call('setMyCommands', params, {
          timeoutMs: 10000,
          retries: 2,
          baseDelayMs: 1000,
        });
        if (!r.ok) {
          this.logger.log('WARN', 'TG_SET_COMMANDS_FAILED', {
            scope: scope ? scope.type : 'default',
            error: r.error,
          });
        }
      } catch (err) {
        this.logger.log('WARN', 'TG_SET_COMMANDS_ERROR', {
          scope: scope ? scope.type : 'default',
          error: (err as Error).message,
        });
      }
    }
  }

  async getUpdates(offset: number, timeoutSec: number): Promise<TgUpdate[]> {
    const r = await this.call(
      'getUpdates',
      { offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] },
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

  /** 发送带 inline keyboard 的消息（用于工具调用审批） */
  async sendMessageWithKeyboard(
    chatId: number,
    text: string,
    replyMarkup: unknown
  ): Promise<number | null> {
    try {
      const r = await this.call(
        'sendMessage',
        { chat_id: chatId, text, reply_markup: replyMarkup },
        { timeoutMs: 15000, retries: 2, baseDelayMs: 1000 }
      );
      if (!r.ok) {
        this.logger.log('WARN', 'TG_SEND_KEYBOARD_FAILED', { chatId, error: r.error });
        return null;
      }
      return (r.result as { message_id: number }).message_id;
    } catch (err) {
      this.logger.log('ERROR', 'TG_SEND_KEYBOARD_ERROR', {
        chatId,
        error: (err as Error).message,
      });
      return null;
    }
  }

  /** 更新消息 inline keyboard（传 { inline_keyboard: [] } 可清除按钮） */
  async editMessageReplyMarkup(
    chatId: number,
    msgId: number,
    replyMarkup: unknown
  ): Promise<boolean> {
    const task = async (): Promise<boolean> => {
      try {
        const r = await this.call(
          'editMessageReplyMarkup',
          { chat_id: chatId, message_id: msgId, reply_markup: replyMarkup },
          { timeoutMs: 15000, retries: 1, baseDelayMs: 1000 }
        );
        if (!r.ok) {
          if (/not modified/i.test(r.error)) return true;
          this.logger.log('WARN', 'TG_EDIT_MARKUP_FAILED', { msgId, error: r.error });
          return false;
        }
        return true;
      } catch (err) {
        this.logger.log('ERROR', 'TG_EDIT_MARKUP_ERROR', {
          msgId,
          error: (err as Error).message,
        });
        return false;
      }
    };
    return this.enqueueEdit(task);
  }

  /** 回应 callback_query（停止 TG 客户端按钮转圈） */
  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    try {
      const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
      if (text) body.text = truncate(text, 200);
      const r = await this.call('answerCallbackQuery', body, {
        timeoutMs: 10000,
        retries: 1,
        baseDelayMs: 1000,
      });
      if (!r.ok) {
        this.logger.log('WARN', 'TG_ANSWER_CALLBACK_FAILED', { error: r.error });
      }
    } catch (err) {
      this.logger.log('WARN', 'TG_ANSWER_CALLBACK_ERROR', {
        error: (err as Error).message,
      });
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

  /** 获取 Telegram 文件信息（用于下载入站附件） */
  async getFile(fileId: string): Promise<TgFile> {
    const r = await this.call(
      'getFile',
      { file_id: fileId },
      { timeoutMs: 15000, retries: 2, baseDelayMs: 1000 }
    );
    if (!r.ok) throw new Error(`getFile failed: ${r.error}`);
    return r.result as TgFile;
  }

  /** 下载 Telegram 文件（标准 Bot API 限制 20MB 以内） */
  async downloadFile(filePath: string, maxBytes = 20 * 1024 * 1024): Promise<Buffer> {
    if (!filePath) throw new Error('文件路径为空');
    const encoded = filePath.split('/').map(encodeURIComponent).join('/');
    const url = `${TG_FILE_API_BASE}${this.token}/${encoded}`;
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          const err = new Error(`下载文件失败 HTTP ${res.status}: ${body.slice(0, 200)}`);
          if (res.status >= 500 && attempt < 2) {
            lastErr = err;
            await sleep(1000 * attempt);
            continue;
          }
          throw err;
        }
        const len = Number(res.headers.get('content-length') ?? 0);
        if (len > maxBytes) {
          throw new Error(`文件过大（${formatBytes(len)}），下载上限 ${formatBytes(maxBytes)}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxBytes) {
          throw new Error(`文件过大（${formatBytes(buf.length)}），下载上限 ${formatBytes(maxBytes)}`);
        }
        return buf;
      } catch (err) {
        const e = err as Error;
        const isRetryable =
          (e.name === 'TimeoutError' || e.name === 'AbortError' || e.message.includes('fetch failed')) &&
          attempt < 2;
        if (isRetryable) {
          lastErr = e;
          await sleep(1000 * attempt);
          continue;
        }
        throw e;
      }
    }
    throw lastErr ?? new Error('下载文件失败');
  }

  /** 上传普通文件到聊天（multipart/form-data，标准 Bot API 50MB 上限） */
  async sendDocument(
    chatId: number,
    filePath: string,
    caption?: string
  ): Promise<{ ok: true; messageId: number } | { ok: false; error: string }> {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return { ok: false, error: '不是普通文件' };
      if (stat.size > TG_MAX_UPLOAD_BYTES) {
        return {
          ok: false,
          error: `文件过大（${formatBytes(stat.size)}），Telegram 上传上限 ${formatBytes(TG_MAX_UPLOAD_BYTES)}`,
        };
      }
      const buf = fs.readFileSync(filePath);
      const fileName = path.basename(filePath);
      const cap = caption?.trim() ? truncate(caption.trim(), TG_MAX_CAPTION) : undefined;
      const makeForm = (): FormData => {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        form.append('document', new Blob([buf], { type: 'application/octet-stream' }), fileName);
        if (cap) form.append('caption', cap);
        return form;
      };
      const r = await this.request('sendDocument', () => ({ body: makeForm() }), {
        timeoutMs: 120000,
        retries: 1,
        baseDelayMs: 1000,
      });
      if (!r.ok) {
        this.logger.log('WARN', 'TG_SEND_DOCUMENT_FAILED', {
          chatId,
          fileName,
          size: stat.size,
          error: r.error,
        });
        return { ok: false, error: r.error };
      }
      return { ok: true, messageId: (r.result as { message_id: number }).message_id };
    } catch (err) {
      const msg = (err as Error).message;
      this.logger.log('ERROR', 'TG_SEND_DOCUMENT_ERROR', { chatId, filePath, error: msg });
      return { ok: false, error: msg };
    }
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
