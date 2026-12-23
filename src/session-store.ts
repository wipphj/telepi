import fs from 'node:fs';
import path from 'node:path';
import {
  calculateMessageCost,
  dateKeyShanghai,
  type BillingMessage,
  type CostSummary,
} from './billing.js';

export interface WebImage {
  mimeType: string;
  /** base64 编码（不含 data: 前缀） */
  data: string;
}

export interface WebToolCall {
  name: string;
  summary: string;
}

export interface WebMessage {
  role: 'user' | 'assistant';
  text: string;
  thinking?: string;
  toolCalls?: WebToolCall[];
  images?: WebImage[];
  timestamp: number;
  provider?: string;
  model?: string;
  /** 本轮（一个 user 消息之后的所有 assistant 调用）累计费用 */
  turnCost?: CostSummary;
  turnDateKey?: string;
  /** 服务端生成的费用 footer */
  footer?: string;
}

export interface SessionMeta {
  file: string;
  fileName: string;
  id: string;
  cwd?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount: number;
  summary: string;
  active?: boolean;
}

interface ContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  name?: string;
  arguments?: unknown;
}

function truncateText(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

function parseTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return t;
  }
  return fallback;
}

function extractParts(content: unknown): {
  text: string;
  thinking: string;
  toolCalls: WebToolCall[];
  images: WebImage[];
} {
  let text = '';
  let thinking = '';
  const toolCalls: WebToolCall[] = [];
  const images: WebImage[] = [];
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    for (const raw of content) {
      const part = raw as ContentPart;
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        text += part.text;
      } else if (part.type === 'thinking' && typeof part.thinking === 'string') {
        thinking += part.thinking;
      } else if (part.type === 'toolCall') {
        let summary = '';
        try {
          summary = truncateText(JSON.stringify(part.arguments ?? {}), 140);
        } catch {
          summary = '';
        }
        toolCalls.push({ name: part.name ?? 'tool', summary });
      } else if (part.type === 'image' && typeof part.data === 'string') {
        images.push({ data: part.data, mimeType: part.mimeType ?? 'image/png' });
      }
    }
  }
  return { text, thinking, toolCalls, images };
}

function emptyCostSummary(): CostSummary {
  return {
    cny: 0,
    exactCny: 0,
    estimatedCny: 0,
    turns: 0,
    peakTurns: 0,
    offpeakTurns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

function addAssistantCost(turn: CostSummary, msg: BillingMessage, now: number): void {
  const cost = calculateMessageCost(msg, now);
  turn.turns += 1;
  turn.cny += cost.cny;
  turn.exactCny += cost.exactCny;
  turn.estimatedCny += cost.estimatedCny;
  turn.input += msg.usage?.input ?? 0;
  turn.output += msg.usage?.output ?? 0;
  turn.cacheRead += msg.usage?.cacheRead ?? 0;
  turn.cacheWrite += msg.usage?.cacheWrite ?? 0;
  if (cost.tier === 'peak') turn.peakTurns += 1;
  else if (cost.tier === 'offpeak') turn.offpeakTurns += 1;
}

/**
 * 读取单个 session JSONL，转换为 Web 聊天消息列表。
 * 只读、不写文件；同一时刻 JSONL 写者仍只有 telepi 进程。
 */
export function readSessionMessages(filePath: string, now: number = Date.now()): WebMessage[] {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const messages: WebMessage[] = [];
  let pendingTurn = emptyCostSummary();
  let lastAssistantIndex = -1;

  const mergeText = (a: string | undefined, b: string | undefined): string => {
    const left = (a ?? '').trim();
    const right = (b ?? '').trim();
    if (!left) return right;
    if (!right) return left;
    return `${left}\n\n${right}`;
  };

  const flushTurn = (): void => {
    if (pendingTurn.turns > 0 && lastAssistantIndex >= 0) {
      const target = messages[lastAssistantIndex];
      if (target && target.role === 'assistant') {
        target.turnCost = { ...pendingTurn };
        target.turnDateKey = dateKeyShanghai(target.timestamp);
      }
    }
    pendingTurn = emptyCostSummary();
    lastAssistantIndex = -1;
  };

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== 'object') continue;
    const rec = record as {
      type?: string;
      timestamp?: unknown;
      message?: {
        role?: string;
        content?: unknown;
        timestamp?: unknown;
        provider?: string;
        model?: string;
        usage?: BillingMessage['usage'];
      };
    };
    if (rec.type !== 'message' || !rec.message) continue;
    const m = rec.message;
    const role = m.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const timestamp = parseTimestamp(m.timestamp, parseTimestamp(rec.timestamp, 0));
    const parts = extractParts(m.content);

    if (role === 'user') {
      flushTurn();
      messages.push({
        role: 'user',
        text: parts.text,
        ...(parts.images.length > 0 ? { images: parts.images } : {}),
        timestamp,
      });
      continue;
    }

    // 同一 user turn 内的多次 assistant 调用（工具调用循环）合并为一个 Web 消息：
    // 合并思考过程、工具调用与正文，避免历史记录里出现大量单独的「思考过程」气泡。
    const existing = lastAssistantIndex >= 0 ? messages[lastAssistantIndex] : undefined;
    if (existing && existing.role === 'assistant') {
      existing.text = mergeText(existing.text, parts.text);
      if (parts.thinking) existing.thinking = mergeText(existing.thinking, parts.thinking);
      if (parts.toolCalls.length > 0) {
        existing.toolCalls = [...(existing.toolCalls ?? []), ...parts.toolCalls];
      }
      existing.timestamp = timestamp;
      if (m.provider) existing.provider = m.provider;
      if (m.model) existing.model = m.model;
    } else {
      const assistant: WebMessage = {
        role: 'assistant',
        text: parts.text,
        ...(parts.thinking ? { thinking: parts.thinking } : {}),
        ...(parts.toolCalls.length > 0 ? { toolCalls: parts.toolCalls } : {}),
        timestamp,
        ...(m.provider ? { provider: m.provider } : {}),
        ...(m.model ? { model: m.model } : {}),
      };
      messages.push(assistant);
      lastAssistantIndex = messages.length - 1;
    }

    if (m.usage) {
      const billingMsg = m as unknown as BillingMessage;
      addAssistantCost(pendingTurn, { ...billingMsg, role: 'assistant', timestamp }, now);
    }
  }
  flushTurn();
  return messages;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  meta: SessionMeta;
}

const listCache = new Map<string, CacheEntry>();

/** 列出会话目录下的历史会话（按最近更新时间倒序） */
export function listSessions(
  sessionDir: string,
  activeFile?: string
): SessionMeta[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }

  const metas: SessionMeta[] = [];
  for (const fileName of files) {
    const full = path.join(sessionDir, fileName);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    const cached = listCache.get(full);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      metas.push({
        ...cached.meta,
        active: activeFile ? path.resolve(activeFile) === path.resolve(full) : false,
      });
      continue;
    }

    const meta: SessionMeta = {
      file: full,
      fileName,
      id: fileName,
      createdAt: stat.birthtimeMs || stat.mtimeMs,
      updatedAt: stat.mtimeMs,
      messageCount: 0,
      userMessageCount: 0,
      summary: '',
    };

    try {
      const raw = fs.readFileSync(full, 'utf-8');
      let firstUser: string | undefined;
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (!record || typeof record !== 'object') continue;
        const rec = record as {
          type?: string;
          id?: string;
          timestamp?: unknown;
          cwd?: string;
          message?: { role?: string; content?: unknown; timestamp?: unknown };
        };
        if (rec.type === 'session') {
          if (rec.id) meta.id = rec.id;
          if (typeof rec.cwd === 'string') meta.cwd = rec.cwd;
          const ts = parseTimestamp(rec.timestamp);
          if (ts > 0) meta.createdAt = ts;
          continue;
        }
        if (rec.type !== 'message' || !rec.message) continue;
        const role = rec.message.role;
        if (role !== 'user' && role !== 'assistant') continue;
        meta.messageCount += 1;
        if (role === 'user') {
          meta.userMessageCount += 1;
          if (firstUser === undefined) {
            const parts = extractParts(rec.message.content);
            const text = parts.text.trim() || (parts.images.length > 0 ? '[图片]' : '');
            if (text) firstUser = text;
          }
        }
        const ts = parseTimestamp(rec.message.timestamp, parseTimestamp(rec.timestamp, 0));
        if (ts > meta.updatedAt) meta.updatedAt = ts;
      }
      meta.summary = firstUser ? truncateText(firstUser, 100) : '(空会话)';
    } catch {
      meta.summary = '(无法读取)';
    }

    listCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
    metas.push({
      ...meta,
      active: activeFile ? path.resolve(activeFile) === path.resolve(full) : false,
    });
  }

  metas.sort((a, b) => b.updatedAt - a.updatedAt);
  return metas;
}

/** 安全解析会话文件名（只允许 sessionDir 目录下的 *.jsonl 普通文件名） */
export function resolveSessionFile(
  sessionDir: string,
  fileNameOrPath: string
): { ok: true; path: string; fileName: string } | { ok: false; error: string } {
  const input = fileNameOrPath.trim();
  if (!input) return { ok: false, error: '会话文件为空' };
  if (input.includes('\0') || input.includes('/') || input.includes('\\')) {
    return { ok: false, error: '非法会话文件名' };
  }
  const base = path.basename(input);
  if (base !== input || !base.endsWith('.jsonl')) {
    return { ok: false, error: '只允许访问 .jsonl 会话文件' };
  }
  const full = path.resolve(sessionDir, base);
  const rel = path.relative(path.resolve(sessionDir), full);
  if (rel !== base || path.isAbsolute(rel)) {
    return { ok: false, error: '会话路径越界' };
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    return { ok: false, error: '会话文件不存在' };
  }
  return { ok: true, path: full, fileName: base };
}
