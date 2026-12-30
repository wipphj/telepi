import crypto from 'node:crypto';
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
  id?: string;
  name: string;
  summary: string;
  /** 完整参数（格式化 JSON，过长会截断） */
  args?: string;
  /** 工具返回内容（过长会截断） */
  result?: string;
  isError?: boolean;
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
  /** 用户自定义会话名（来自 JSONL 中最新一条 session_info）；未命名时为空 */
  name?: string;
  /** 是否已归档（归档仅影响 Web 侧折叠展示，不删除任何内容） */
  archived?: boolean;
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
  id?: string;
}

function truncateText(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

/** 保留原始换行与缩进的大段文本截断 */
function truncateRaw(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（已截断，原始长度 ${s.length} 字符）`;
}

const TOOL_ARGS_MAX = 20000;
const TOOL_RESULT_MAX = 20000;

export interface FormattedToolArgs {
  summary: string;
  /** 格式化 JSON 字符串；无法序列化时为空串 */
  args: string;
}

/** 工具参数格式化为前端展示用的摘要与完整 JSON（共享给历史读取与实时推送） */
export function formatToolArgs(args: unknown): FormattedToolArgs {
  try {
    return {
      summary: truncateText(JSON.stringify(args ?? {}), 140),
      args: truncateRaw(JSON.stringify(args ?? {}, null, 2), TOOL_ARGS_MAX),
    };
  } catch {
    return { summary: '', args: '' };
  }
}

/** 工具返回内容抽取为纯文本并截断（共享给历史读取与实时推送） */
export function formatToolResult(result: unknown): string {
  if (typeof result === 'string') return truncateRaw(result, TOOL_RESULT_MAX);
  if (!result || typeof result !== 'object') return '';
  const content = (result as { content?: unknown }).content;
  if (content === undefined) return '';
  return truncateRaw(extractParts(content).text, TOOL_RESULT_MAX);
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
        const { summary, args } = formatToolArgs(part.arguments);
        toolCalls.push({
          ...(typeof part.id === 'string' ? { id: part.id } : {}),
          name: part.name ?? 'tool',
          summary,
          ...(args ? { args } : {}),
        });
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
        toolCallId?: string;
        isError?: boolean;
      };
    };
    if (rec.type !== 'message' || !rec.message) continue;
    const m = rec.message;
    const role = m.role;
    if (role === 'toolResult') {
      // 把工具结果挂到同一轮已有的工具调用上，供前端展开查看
      const target = lastAssistantIndex >= 0 ? messages[lastAssistantIndex] : undefined;
      const callId = m.toolCallId;
      if (target && target.role === 'assistant' && callId && target.toolCalls) {
        const call = target.toolCalls.find((tc) => tc.id === callId);
        if (call) {
          const resultText = extractParts(m.content).text;
          if (resultText) call.result = truncateRaw(resultText, TOOL_RESULT_MAX);
          if (m.isError) call.isError = true;
        }
      }
      continue;
    }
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
  ino: number;
  /** 已解析到的字节偏移（始终位于完整行边界） */
  offset: number;
  meta: SessionMeta;
  /** 汇总会话元数据时的中间状态（首条用户消息 / 自定义名称） */
  firstUser?: string;
  sessionName?: string;
  failed?: boolean;
}

const listCache = new Map<string, CacheEntry>();

/** 把一行 JSONL 汇总进会话元数据（供全量与增量解析共用） */
function applySessionLine(entry: CacheEntry, line: string): void {
  if (!line.trim()) return;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (!record || typeof record !== 'object') return;
  const rec = record as {
    type?: string;
    id?: string;
    timestamp?: unknown;
    cwd?: string;
    name?: unknown;
    message?: { role?: string; content?: unknown; timestamp?: unknown };
  };
  const meta = entry.meta;
  if (rec.type === 'session') {
    if (rec.id) meta.id = rec.id;
    if (typeof rec.cwd === 'string') meta.cwd = rec.cwd;
    const ts = parseTimestamp(rec.timestamp);
    if (ts > 0) meta.createdAt = ts;
    return;
  }
  if (rec.type === 'session_info') {
    const n = typeof rec.name === 'string' ? rec.name.trim() : '';
    entry.sessionName = n || undefined;
    return;
  }
  if (rec.type !== 'message' || !rec.message) return;
  const role = rec.message.role;
  if (role !== 'user' && role !== 'assistant') return;
  meta.messageCount += 1;
  if (role === 'user') {
    meta.userMessageCount += 1;
    if (entry.firstUser === undefined) {
      const parts = extractParts(rec.message.content);
      const text = parts.text.trim() || (parts.images.length > 0 ? '[图片]' : '');
      if (text) entry.firstUser = text;
    }
  }
  const ts = parseTimestamp(rec.message.timestamp, parseTimestamp(rec.timestamp, 0));
  if (ts > meta.updatedAt) meta.updatedAt = ts;
}

/** 解析完一段完整行后刷新派生字段（summary / name） */
function finalizeMeta(entry: CacheEntry): void {
  const meta = entry.meta;
  meta.summary = entry.firstUser ? truncateText(entry.firstUser, 100) : '(空会话)';
  if (entry.sessionName) meta.name = entry.sessionName;
  else delete meta.name;
}

/** 从指定字节偏移读取追加的完整行，返回消费的字节数与行列表 */
function readCompleteLines(
  filePath: string,
  offset: number,
  size: number
): { lines: string[]; consumed: number } {
  const length = size - offset;
  if (length <= 0) return { lines: [], consumed: 0 };
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    const chunk = buf.subarray(0, read).toString('utf-8');
    const lastNewline = chunk.lastIndexOf('\n');
    const complete = lastNewline >= 0 ? chunk.slice(0, lastNewline) : '';
    const consumedComplete = lastNewline >= 0 ? Buffer.byteLength(chunk.slice(0, lastNewline + 1), 'utf-8') : 0;
    const tail = chunk.slice(lastNewline + 1);
    // 末尾无换行：若是完整 JSON（历史文件可能不带结尾换行）则一并消费；
    // 若是写入中的半行则留给下次继续解析。
    if (tail.trim()) {
      try {
        JSON.parse(tail);
        return {
          lines: complete ? [...complete.split('\n'), tail] : [tail],
          consumed: Buffer.byteLength(chunk, 'utf-8'),
        };
      } catch {
        /* 不完整行，等待下次 */
      }
    }
    if (lastNewline < 0) return { lines: [], consumed: 0 };
    return { lines: complete ? complete.split('\n') : [], consumed: consumedComplete };
  } finally {
    fs.closeSync(fd);
  }
}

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
  const present = new Set(files);
  for (const cachedPath of listCache.keys()) {
    if (path.dirname(cachedPath) === sessionDir && !present.has(path.basename(cachedPath))) {
      listCache.delete(cachedPath);
    }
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
    const resolveActive = (): boolean =>
      activeFile ? path.resolve(activeFile) === path.resolve(full) : false;
    let cached = listCache.get(full);

    // 文件被替换（inode 变化）时丢弃缓存，强制全量解析
    if (cached && cached.ino !== stat.ino) {
      listCache.delete(full);
      cached = undefined;
    }

    // 文件未变化：命中缓存
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      metas.push({ ...cached.meta, active: resolveActive() });
      continue;
    }

    // 追加写入且缓存仍有效（JSONL 只会 append）：只解析新增的完整行
    if (
      cached &&
      !cached.failed &&
      cached.offset > 0 &&
      stat.size > cached.offset &&
      stat.size >= cached.size
    ) {
      try {
        const { lines, consumed } = readCompleteLines(full, cached.offset, stat.size);
        for (const line of lines) applySessionLine(cached, line);
        cached.offset += consumed;
        cached.size = stat.size;
        cached.mtimeMs = stat.mtimeMs;
        cached.meta.updatedAt = Math.max(cached.meta.updatedAt, stat.mtimeMs);
        finalizeMeta(cached);
        metas.push({ ...cached.meta, active: resolveActive() });
        continue;
      } catch {
        // 增量失败则回退到全量解析
        cached = undefined;
        listCache.delete(full);
      }
    }

    const entry: CacheEntry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      offset: 0,
      meta: {
        file: full,
        fileName,
        id: fileName,
        createdAt: stat.birthtimeMs || stat.mtimeMs,
        updatedAt: stat.mtimeMs,
        messageCount: 0,
        userMessageCount: 0,
        summary: '',
      },
    };

    try {
      const { lines, consumed } = readCompleteLines(full, 0, stat.size);
      for (const line of lines) applySessionLine(entry, line);
      entry.offset = consumed;
      // 末尾可能有不完整行（写入中），下次文件变大时从 entry.offset 继续解析
      finalizeMeta(entry);
    } catch {
      entry.meta.summary = '(无法读取)';
      entry.failed = true;
    }

    listCache.set(full, entry);
    metas.push({ ...entry.meta, active: resolveActive() });
  }

  metas.sort((a, b) => b.updatedAt - a.updatedAt);
  return metas;
}

/** 安全解析会话文件名（只允许 sessionDir 目录下的 *.jsonl 普通文件名） */
export function resolveSessionFile(
  sessionDir: string,
  fileNameOrPath: string,
  options: { allowMissing?: boolean } = {}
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
    if (options.allowMissing) return { ok: true, path: full, fileName: base };
    return { ok: false, error: '会话文件不存在' };
  }
  return { ok: true, path: full, fileName: base };
}


/** 清洗用户输入的会话名：去换行、去首尾空白、最多 100 字 */
export function sanitizeSessionName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
}

/**
 * 向历史会话 JSONL 追加一条 session_info 命名记录（用于非当前活跃会话）。
 * 与 pi SessionManager.appendSessionInfo 的格式保持一致。
 */
export function appendSessionName(filePath: string, rawName: string): string {
  const name = sanitizeSessionName(rawName);
  const raw = fs.readFileSync(filePath, 'utf-8');
  const ids = new Set<string>();
  let lastId: string | null = null;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    const r = rec as { id?: unknown };
    if (typeof r.id === 'string' && r.id) {
      ids.add(r.id);
      lastId = r.id;
    }
  }
  let id = crypto.randomUUID().slice(0, 8);
  while (ids.has(id)) id = crypto.randomUUID().slice(0, 8);
  const entry = {
    type: 'session_info',
    id,
    parentId: lastId,
    timestamp: new Date().toISOString(),
    name,
  };
  const needsNewline = raw.length > 0 && !raw.endsWith('\n');
  fs.appendFileSync(filePath, `${needsNewline ? '\n' : ''}${JSON.stringify(entry)}\n`, 'utf-8');
  listCache.delete(path.resolve(filePath));
  return name;
}

const ARCHIVE_FILE_NAME = '.session-archive.json';

/** 读取会话归档清单（仅文件名，持久化在会话目录下） */
export function readSessionArchive(sessionDir: string): Set<string> {
  try {
    const raw = fs.readFileSync(path.join(sessionDir, ARCHIVE_FILE_NAME), 'utf-8');
    const arr: unknown = JSON.parse(raw);
    if (Array.isArray(arr)) {
      return new Set(arr.filter((x): x is string => typeof x === 'string' && x.length > 0));
    }
  } catch {
    /* 文件不存在或损坏时视为无归档 */
  }
  return new Set();
}

/** 原子写入会话归档清单 */
export function writeSessionArchive(sessionDir: string, files: Iterable<string>): void {
  const filePath = path.join(sessionDir, ARCHIVE_FILE_NAME);
  const tmpPath = `${filePath}.tmp`;
  const list = [...files].sort();
  fs.writeFileSync(tmpPath, `${JSON.stringify(list, null, 2)}\n`, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

/** 删除历史会话文件并清理列表缓存 */
export function deleteSessionFile(filePath: string): void {
  const resolved = path.resolve(filePath);
  fs.unlinkSync(resolved);
  listCache.delete(resolved);
}
