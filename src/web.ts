import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from './config.js';
import type { FileLogger } from './logger.js';
import type { AgentBridge } from './agent.js';
import type { TelegramDaemon } from './daemon.js';
import type { ApprovalBroker } from './approval.js';
import type { ReminderScheduler } from './scheduler.js';
import type { DailyUsageStore } from './daily-usage.js';
import type { EventBus, TelepiEvent } from './event-bus.js';
import {
  dateKeyShanghai,
  emptyDayCost,
  formatCostFooter,
  summarizeCost,
  type DayCost,
} from './billing.js';
import {
  MAX_INBOUND_IMAGES,
  formatBytes,
  type PromptImage,
} from './attachments.js';
import { readCommandEntries } from './command-log.js';
import {
  appendSessionName,
  deleteSessionFile,
  listSessions,
  readSessionArchive,
  readSessionMessages,
  resolveSessionFile,
  sanitizeSessionName,
  writeSessionArchive,
  type WebMessage,
} from './session-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.resolve(__dirname, '..', 'web');

const MAX_JSON_BODY_BYTES = 30 * 1024 * 1024;
const MAX_PROMPT_TEXT_LENGTH = 200_000;
const MAX_WEB_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024;

export interface WebServerOptions {
  config: Config;
  logger: FileLogger;
  bridge: AgentBridge;
  daemon: TelegramDaemon;
  approvals: ApprovalBroker;
  scheduler: ReminderScheduler;
  dailyUsage: DailyUsageStore;
  events: EventBus;
  ownerChatId: number;
  /** 会话目录；默认取当前 sessionFile 所在目录 */
  sessionDir?: string;
  /** 静态页面目录（测试可覆盖） */
  webDir?: string;
}

type JsonObject = Record<string, unknown>;

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ab.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

/**
 * 给历史消息附上每轮费用 footer。
 * 「今日」按时间顺序累计到该轮消息为止（而不是整天的最终总额），
 * 这样历史里每条回复显示的今日费用会随消息时间递增。
 */
function attachMessageFooters(messages: WebMessage[]): WebMessage[] {
  const runningByDate = new Map<string, DayCost>();
  return messages.map((msg) => {
    if (!msg.turnCost) return msg;
    const cost = msg.turnCost;
    const dateKey = msg.turnDateKey ?? dateKeyShanghai(msg.timestamp);
    const prev = runningByDate.get(dateKey) ?? emptyDayCost();
    const acc: DayCost = {
      cny: prev.cny + cost.cny,
      exactCny: prev.exactCny + cost.exactCny,
      estimatedCny: prev.estimatedCny + cost.estimatedCny,
      turns: prev.turns + cost.turns,
      input: prev.input + cost.input,
      output: prev.output + cost.output,
      cacheRead: prev.cacheRead + cost.cacheRead,
      cacheWrite: prev.cacheWrite + cost.cacheWrite,
    };
    runningByDate.set(dateKey, acc);
    return { ...msg, footer: formatCostFooter(cost, acc) };
  });
}

export class WebServer {
  private readonly opts: WebServerOptions;
  private server: http.Server | null = null;
  private readonly sseClients = new Set<http.ServerResponse>();
  private unsubscribe: (() => void) | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private listeningPort: number | null = null;

  constructor(options: WebServerOptions) {
    this.opts = options;
  }

  get port(): number | null {
    return this.listeningPort;
  }

  private get logger(): FileLogger {
    return this.opts.logger;
  }

  private get bridge(): AgentBridge {
    return this.opts.bridge;
  }

  private get webDir(): string {
    return this.opts.webDir ?? DEFAULT_WEB_DIR;
  }

  private getSessionDir(): string | undefined {
    if (this.opts.sessionDir) return this.opts.sessionDir;
    const file = this.bridge.sessionFile;
    return file ? path.dirname(file) : undefined;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const { config, events } = this.opts;
    const host = config.webHost || '127.0.0.1';
    const port = config.webPort;

    this.unsubscribe = events.on((event: TelepiEvent) => this.broadcast(event));

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        this.logger.log('ERROR', 'WEB_REQUEST_FAILED', {
          method: req.method,
          url: req.url,
          error: (err as Error).message,
        });
        if (!res.headersSent) {
          this.sendJson(res, 500, { ok: false, error: '内部错误' });
        } else {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      });
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const addr = server.address();
        this.listeningPort =
          addr && typeof addr === 'object' ? addr.port : typeof port === 'number' ? port : null;
        this.logger.log('INFO', 'WEB_STARTED', {
          host,
          port: this.listeningPort,
          sessionDir: this.getSessionDir(),
        });
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    // SSE 心跳，防止反向代理空闲断开
    this.heartbeat = setInterval(() => {
      for (const client of [...this.sseClients]) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, 20_000);
    this.heartbeat.unref?.();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    for (const client of [...this.sseClients]) {
      try {
        client.end();
      } catch {
        /* ignore */
      }
    }
    this.sseClients.clear();
    const server = this.server;
    this.server = null;
    this.listeningPort = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // 兜底：不无限等待 keep-alive 连接
      setTimeout(() => resolve(), 1000).unref?.();
    });
  }

  private broadcast(event: TelepiEvent): void {
    if (this.sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of [...this.sseClients]) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private tokenFromRequest(req: http.IncomingMessage, url: URL): string {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      return auth.slice(7).trim();
    }
    const header = req.headers['x-telepi-token'];
    if (typeof header === 'string') return header.trim();
    return (url.searchParams.get('token') ?? '').trim();
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    const expected = this.opts.config.webToken;
    if (!expected) return false;
    return safeEqual(this.tokenFromRequest(req, url), expected);
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(payload);
  }

  private sendStatic(res: http.ServerResponse, filePath: string, contentType: string): void {
    try {
      const content = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
      });
      res.end(content);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        throw Object.assign(new Error('请求体过大'), { status: 413 });
      }
      chunks.push(buf);
    }
    if (total === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
    } catch {
      throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    // 静态页无需 token（页面本身不含敏感数据；API 全部要求 token）
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      this.sendStatic(res, path.join(this.webDir, 'index.html'), 'text/html; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/app.js') {
      this.sendStatic(
        res,
        path.join(this.webDir, 'app.js'),
        'application/javascript; charset=utf-8'
      );
      return;
    }
    if (method === 'GET' && pathname === '/style.css') {
      this.sendStatic(res, path.join(this.webDir, 'style.css'), 'text/css; charset=utf-8');
      return;
    }
    if (method === 'GET' && pathname === '/sw.js') {
      this.sendStatic(
        res,
        path.join(this.webDir, 'sw.js'),
        'application/javascript; charset=utf-8'
      );
      return;
    }
    if (method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!pathname.startsWith('/api/')) {
      this.sendJson(res, 404, { ok: false, error: 'Not Found' });
      return;
    }

    if (!this.isAuthorized(req, url)) {
      this.sendJson(res, 401, { ok: false, error: '未授权：缺少或错误的 token' });
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      this.handleSse(req, res);
      return;
    }

    try {
      await this.handleApi(method, pathname, url, req, res);
    } catch (err) {
      const e = err as Error & { status?: number };
      const status = typeof e.status === 'number' ? e.status : 500;
      this.logger.log(status >= 500 ? 'ERROR' : 'WARN', 'WEB_API_ERROR', {
        method,
        pathname,
        status,
        error: e.message,
      });
      this.sendJson(res, status, { ok: false, error: e.message });
    }
  }

  private buildState(): JsonObject {
    const { bridge, approvals, scheduler, ownerChatId, dailyUsage } = this.opts;
    return {
      running: bridge.isRunning,
      session: bridge.getStatus(),
      activeFile: bridge.sessionFile ?? null,
      sessionDir: this.getSessionDir() ?? null,
      dayCost: dailyUsage.getToday(),
      sessionCost: summarizeCost(bridge.getBillingMessages()),
      approvals: approvals.pendingList(),
      schedules: scheduler.list(ownerChatId),
      ownerChatId,
      serverTime: Date.now(),
    };
  }

  private handleSse(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.flushHeaders?.();
    this.sseClients.add(res);

    try {
      res.write(': connected\n\n');
      res.write(`data: ${JSON.stringify({ type: 'state', state: this.buildState() })}\n\n`);
    } catch {
      this.sseClients.delete(res);
      return;
    }

    const cleanup = (): void => {
      this.sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  private async handleApi(
    method: string,
    pathname: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const { bridge, daemon, approvals, scheduler, dailyUsage, ownerChatId, logger } = this.opts;

    if (method === 'GET' && pathname === '/api/state') {
      this.sendJson(res, 200, { ok: true, ...this.buildState() });
      return;
    }

    if (method === 'POST' && pathname === '/api/client-log') {
      const body = await this.readJsonBody(req);
      const obj = isObject(body) ? body : {};
      const event = typeof obj.event === 'string' ? obj.event.slice(0, 80) : '';
      const detail = isObject(obj.detail) ? JSON.stringify(obj.detail).slice(0, 600) : '';
      logger.log('INFO', 'WEB_CLIENT_LOG', { event, detail });
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && pathname === '/api/sessions') {
      const dir = this.getSessionDir();
      const sessions = dir ? listSessions(dir, bridge.sessionFile) : [];
      if (dir && sessions.length > 0) {
        const archived = readSessionArchive(dir);
        for (const s of sessions) {
          if (archived.has(s.fileName)) s.archived = true;
        }
      }
      this.sendJson(res, 200, {
        ok: true,
        activeFile: bridge.sessionFile ?? null,
        sessions,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/messages') {
      const dir = this.getSessionDir();
      const requested = (url.searchParams.get('file') ?? '').trim();
      let target = bridge.sessionFile;
      let isActive = true;
      if (requested) {
        if (!dir) {
          this.sendJson(res, 200, { ok: true, file: null, isActive: false, messages: [], dayCost: dailyUsage.getToday() });
          return;
        }
        const resolved = resolveSessionFile(dir, requested);
        if (!resolved.ok) {
          this.sendJson(res, 400, { ok: false, error: resolved.error });
          return;
        }
        target = resolved.path;
        isActive = bridge.sessionFile ? path.resolve(bridge.sessionFile) === resolved.path : false;
      }
      if (!target) {
        this.sendJson(res, 200, { ok: true, file: null, isActive: true, messages: [], dayCost: dailyUsage.getToday() });
        return;
      }
      if (!fs.existsSync(target)) {
        this.sendJson(res, 200, { ok: true, file: target, isActive, messages: [], dayCost: dailyUsage.getToday() });
        return;
      }
      const commandMessages: WebMessage[] = readCommandEntries(
        this.opts.config.commandLogFile,
        target
      ).flatMap((entry) => [
        { role: 'user' as const, text: entry.text, timestamp: entry.timestamp },
        {
          role: 'assistant' as const,
          text: entry.output,
          timestamp: entry.timestamp + 1,
        },
      ]);
      const merged = [...readSessionMessages(target), ...commandMessages].sort(
        (a, b) => a.timestamp - b.timestamp
      );
      const messages = attachMessageFooters(merged);
      this.sendJson(res, 200, {
        ok: true,
        file: target,
        fileName: path.basename(target),
        isActive,
        messages,
        dayCost: dailyUsage.getToday(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/schedules') {
      this.sendJson(res, 200, { ok: true, jobs: scheduler.list(ownerChatId) });
      return;
    }

    if (method === 'POST' && pathname === '/api/schedules') {
      const body = await this.readJsonBody(req);
      if (!isObject(body)) return this.sendJson(res, 400, { ok: false, error: '请求体必须是对象' });
      const action = typeof body.action === 'string' ? body.action : '';
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return this.sendJson(res, 400, { ok: false, error: '缺少 id' });
      if (action === 'remove' || action === 'delete' || action === 'cancel') {
        const result = scheduler.remove(id, ownerChatId);
        if (result.ok) this.opts.events.emit({ type: 'schedule_changed' });
        this.sendJson(res, result.ok ? 200 : 404, { ...result, ok: result.ok, jobs: scheduler.list(ownerChatId) });
        return;
      }
      if (action === 'enable' || action === 'disable') {
        const result = scheduler.setEnabled(id, action === 'enable', ownerChatId);
        if (result.ok) this.opts.events.emit({ type: 'schedule_changed' });
        this.sendJson(res, result.ok ? 200 : 404, { ...result, ok: result.ok, jobs: scheduler.list(ownerChatId) });
        return;
      }
      this.sendJson(res, 400, { ok: false, error: `未知 action：${action}` });
      return;
    }

    if (method === 'POST' && pathname === '/api/prompt') {
      const body = await this.readJsonBody(req);
      if (!isObject(body)) return this.sendJson(res, 400, { ok: false, error: '请求体必须是对象' });
      const text = typeof body.text === 'string' ? body.text : '';
      if (text.length > MAX_PROMPT_TEXT_LENGTH) {
        this.sendJson(res, 400, { ok: false, error: '文本过长' });
        return;
      }

      const images = this.parseImages(body.images);
      if (!images.ok) {
        this.sendJson(res, 400, { ok: false, error: images.error });
        return;
      }
      if (!text.trim() && images.images.length === 0) {
        this.sendJson(res, 400, { ok: false, error: '消息不能为空' });
        return;
      }

      const requestedFile = typeof body.sessionFile === 'string' ? body.sessionFile.trim() : '';
      if (requestedFile) {
        const dir = this.getSessionDir();
        if (!dir) return this.sendJson(res, 400, { ok: false, error: '会话目录不可用' });
        // 新建会话在第一条消息前尚未落盘：允许匹配当前活跃会话的缺失文件
        const resolved = resolveSessionFile(dir, requestedFile, { allowMissing: true });
        if (!resolved.ok) return this.sendJson(res, 400, { ok: false, error: resolved.error });
        const current = bridge.sessionFile ? path.resolve(bridge.sessionFile) : null;
        if (current !== resolved.path) {
          if (!fs.existsSync(resolved.path)) {
            this.sendJson(res, 400, { ok: false, error: '会话文件不存在' });
            return;
          }
          if (bridge.isRunning) {
            this.sendJson(res, 409, { ok: false, error: '当前有任务运行中，无法切换会话' });
            return;
          }
          const sw = await bridge.switchSession(resolved.path);
          if (sw.cancelled) {
            this.sendJson(res, 409, { ok: false, error: '切换会话被取消' });
            return;
          }
          this.logger.log('INFO', 'WEB_SESSION_SWITCHED', {
            sessionFile: sw.sessionFile,
            source: 'prompt',
          });
          this.opts.events.emit({
            type: 'session_changed',
            reason: 'switch',
            sessionFile: bridge.sessionFile,
            sessionId: bridge.sessionId,
          });
        }
      }

      const queued = daemon.enqueueWebPrompt(text, { images: images.images });
      if (!queued.ok) {
        this.sendJson(res, 400, { ok: false, error: queued.error });
        return;
      }
      logger.log('INFO', 'WEB_PROMPT_ENQUEUED', {
        textLength: text.length,
        images: images.images.length,
      });
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/command') {
      const body = await this.readJsonBody(req);
      if (!isObject(body) || typeof body.text !== 'string') {
        this.sendJson(res, 400, { ok: false, error: '缺少 text 参数' });
        return;
      }
      const result = await daemon.runWebCommand(body.text);
      if (!result.ok) {
        this.sendJson(res, 400, { ok: false, error: result.error });
        return;
      }
      logger.log('INFO', 'WEB_COMMAND', {
        command: body.text.trim().split(/\s+/)[0],
      });
      this.sendJson(res, 200, { ok: true, output: result.output, entry: result.entry });
      return;
    }

    if (method === 'POST' && pathname === '/api/stop') {
      const stopped = daemon.requestStop();
      this.sendJson(res, 200, { ok: true, stopped });
      return;
    }

    if (method === 'POST' && pathname === '/api/session/new') {
      if (bridge.isRunning) {
        this.sendJson(res, 409, { ok: false, error: '当前有任务运行中，无法新建会话' });
        return;
      }
      const result = await bridge.clear();
      if (result.cancelled) {
        this.sendJson(res, 409, { ok: false, error: '新建会话被取消' });
        return;
      }
      logger.log('INFO', 'WEB_SESSION_NEW', { sessionFile: result.newSessionFile });
      this.opts.events.emit({
        type: 'session_changed',
        reason: 'new',
        sessionFile: bridge.sessionFile,
        sessionId: bridge.sessionId,
      });
      this.sendJson(res, 200, { ok: true, ...this.buildState() });
      return;
    }

    if (method === 'POST' && pathname === '/api/session/switch') {
      if (bridge.isRunning) {
        this.sendJson(res, 409, { ok: false, error: '当前有任务运行中，无法切换会话' });
        return;
      }
      const body = await this.readJsonBody(req);
      if (!isObject(body) || typeof body.file !== 'string') {
        this.sendJson(res, 400, { ok: false, error: '缺少 file 参数' });
        return;
      }
      const dir = this.getSessionDir();
      if (!dir) {
        this.sendJson(res, 400, { ok: false, error: '会话目录不可用' });
        return;
      }
      const resolved = resolveSessionFile(dir, body.file);
      if (!resolved.ok) {
        this.sendJson(res, 400, { ok: false, error: resolved.error });
        return;
      }
      const current = bridge.sessionFile ? path.resolve(bridge.sessionFile) : null;
      if (current !== resolved.path) {
        const sw = await bridge.switchSession(resolved.path);
        if (sw.cancelled) {
          this.sendJson(res, 409, { ok: false, error: '切换会话被取消' });
          return;
        }
        logger.log('INFO', 'WEB_SESSION_SWITCHED', {
          sessionFile: sw.sessionFile,
          source: 'ui',
        });
        this.opts.events.emit({
          type: 'session_changed',
          reason: 'switch',
          sessionFile: bridge.sessionFile,
          sessionId: bridge.sessionId,
        });
      }
      this.sendJson(res, 200, { ok: true, ...this.buildState() });
      return;
    }

    if (method === 'POST' && pathname === '/api/session/rename') {
      const body = await this.readJsonBody(req);
      if (!isObject(body) || typeof body.file !== 'string') {
        this.sendJson(res, 400, { ok: false, error: '缺少 file 参数' });
        return;
      }
      const dir = this.getSessionDir();
      if (!dir) {
        this.sendJson(res, 400, { ok: false, error: '会话目录不可用' });
        return;
      }
      const resolved = resolveSessionFile(dir, body.file);
      if (!resolved.ok) {
        this.sendJson(res, 400, { ok: false, error: resolved.error });
        return;
      }
      const name = sanitizeSessionName(body.name);
      const current = bridge.sessionFile ? path.resolve(bridge.sessionFile) : null;
      try {
        if (current === resolved.path) {
          bridge.renameCurrentSession(name);
        } else {
          appendSessionName(resolved.path, name);
        }
      } catch (err) {
        this.sendJson(res, 400, { ok: false, error: (err as Error).message || '重命名失败' });
        return;
      }
      logger.log('INFO', 'WEB_SESSION_RENAMED', {
        sessionFile: resolved.path,
        hasName: name.length > 0,
      });
      this.opts.events.emit({
        type: 'session_changed',
        reason: 'rename',
        sessionFile: bridge.sessionFile,
        sessionId: bridge.sessionId,
      });
      this.sendJson(res, 200, { ok: true, file: resolved.path, name: name || null });
      return;
    }

    if (method === 'POST' && pathname === '/api/session/archive') {
      const body = await this.readJsonBody(req);
      if (!isObject(body) || typeof body.file !== 'string') {
        this.sendJson(res, 400, { ok: false, error: '缺少 file 参数' });
        return;
      }
      if (body.archived !== undefined && typeof body.archived !== 'boolean') {
        this.sendJson(res, 400, { ok: false, error: 'archived 必须是布尔值' });
        return;
      }
      const archived = body.archived !== false;
      const dir = this.getSessionDir();
      if (!dir) {
        this.sendJson(res, 400, { ok: false, error: '会话目录不可用' });
        return;
      }
      const resolved = resolveSessionFile(dir, body.file);
      if (!resolved.ok) {
        this.sendJson(res, 400, { ok: false, error: resolved.error });
        return;
      }
      try {
        const set = readSessionArchive(dir);
        if (archived) set.add(resolved.fileName);
        else set.delete(resolved.fileName);
        writeSessionArchive(dir, set);
      } catch (err) {
        this.sendJson(res, 400, { ok: false, error: (err as Error).message || '归档失败' });
        return;
      }
      logger.log('INFO', archived ? 'WEB_SESSION_ARCHIVED' : 'WEB_SESSION_UNARCHIVED', {
        sessionFile: resolved.path,
      });
      this.sendJson(res, 200, { ok: true, file: resolved.path, archived });
      return;
    }

    if (method === 'POST' && pathname === '/api/session/delete') {
      const body = await this.readJsonBody(req);
      if (!isObject(body) || typeof body.file !== 'string') {
        this.sendJson(res, 400, { ok: false, error: '缺少 file 参数' });
        return;
      }
      const dir = this.getSessionDir();
      if (!dir) {
        this.sendJson(res, 400, { ok: false, error: '会话目录不可用' });
        return;
      }
      const resolved = resolveSessionFile(dir, body.file);
      if (!resolved.ok) {
        this.sendJson(res, 400, { ok: false, error: resolved.error });
        return;
      }
      const current = bridge.sessionFile ? path.resolve(bridge.sessionFile) : null;
      let startedNew = false;
      try {
        if (current === resolved.path) {
          if (bridge.isRunning) {
            this.sendJson(res, 409, { ok: false, error: '当前有任务运行中，无法删除会话' });
            return;
          }
          const result = await bridge.clear();
          if (result.cancelled) {
            this.sendJson(res, 409, { ok: false, error: '新建会话被取消，未删除' });
            return;
          }
          startedNew = true;
        }
        deleteSessionFile(resolved.path);
      } catch (err) {
        this.sendJson(res, 400, { ok: false, error: (err as Error).message || '删除失败' });
        return;
      }
      logger.log('INFO', 'WEB_SESSION_DELETED', {
        sessionFile: resolved.path,
        startedNew,
      });
      this.opts.events.emit(
        startedNew
          ? {
              type: 'session_changed',
              reason: 'new',
              sessionFile: bridge.sessionFile,
              sessionId: bridge.sessionId,
            }
          : {
              type: 'session_changed',
              reason: 'delete',
              sessionFile: bridge.sessionFile,
              sessionId: bridge.sessionId,
            }
      );
      this.sendJson(res, 200, {
        ok: true,
        deleted: resolved.path,
        startedNew,
        ...(startedNew ? this.buildState() : {}),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/approval') {
      const body = await this.readJsonBody(req);
      if (!isObject(body) || typeof body.id !== 'string' || typeof body.approve !== 'boolean') {
        this.sendJson(res, 400, { ok: false, error: '需要 id 和 approve 布尔值' });
        return;
      }
      const matched = approvals.resolve(body.id, body.approve, 'web');
      if (!matched) {
        this.sendJson(res, 404, { ok: false, error: '该确认已过期或已处理' });
        return;
      }
      logger.log('INFO', 'WEB_APPROVAL_DECIDED', { id: body.id, approved: body.approve });
      this.sendJson(res, 200, { ok: true });
      return;
    }

    this.sendJson(res, 404, { ok: false, error: '未知 API' });
  }

  private parseImages(
    raw: unknown
  ): { ok: true; images: PromptImage[] } | { ok: false; error: string } {
    if (raw === undefined || raw === null) return { ok: true, images: [] };
    if (!Array.isArray(raw)) return { ok: false, error: 'images 必须是数组' };
    if (raw.length > MAX_INBOUND_IMAGES) {
      return { ok: false, error: `单次最多发送 ${MAX_INBOUND_IMAGES} 张图片` };
    }
    const images: PromptImage[] = [];
    let totalBytes = 0;
    for (const item of raw) {
      if (!isObject(item)) return { ok: false, error: '图片项格式错误' };
      const mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim() : '';
      const data = typeof item.data === 'string' ? item.data.trim() : '';
      if (!mimeType.startsWith('image/')) return { ok: false, error: '只支持 image/* 类型' };
      if (!data || !/^[A-Za-z0-9+/=\r\n]+$/.test(data)) {
        return { ok: false, error: '图片 base64 数据无效' };
      }
      const bytes = Buffer.byteLength(data, 'base64');
      totalBytes += bytes;
      if (totalBytes > MAX_WEB_IMAGE_TOTAL_BYTES) {
        return {
          ok: false,
          error: `图片总大小超过上限 ${formatBytes(MAX_WEB_IMAGE_TOTAL_BYTES)}`,
        };
      }
      images.push({ mimeType, data });
    }
    return { ok: true, images };
  }
}
