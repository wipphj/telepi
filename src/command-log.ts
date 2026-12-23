import fs from 'node:fs';
import path from 'node:path';

export interface CommandLogEntry {
  id: string;
  /** 指令原文，如 /status */
  text: string;
  /** 指令输出文本 */
  output: string;
  timestamp: number;
  /** 执行时绑定的会话文件（用于按会话展示历史指令） */
  sessionFile?: string;
  source: 'tg' | 'web';
}

function isValidEntry(v: unknown): v is CommandLogEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    typeof e.text === 'string' &&
    typeof e.output === 'string' &&
    typeof e.timestamp === 'number' &&
    (e.source === 'tg' || e.source === 'web')
  );
}

/** 追加一条指令记录（JSONL，按行追加；损坏行忽略） */
export function appendCommandEntry(filePath: string | undefined, entry: CommandLogEntry): void {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf-8');
}

/** 读取指令记录；指定 sessionFile 时只返回该会话的记录 */
export function readCommandEntries(
  filePath: string | undefined,
  sessionFile?: string
): CommandLogEntry[] {
  if (!filePath) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  const want = sessionFile ? path.resolve(sessionFile) : undefined;
  const entries: CommandLogEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isValidEntry(parsed)) continue;
    if (want) {
      if (!parsed.sessionFile) continue;
      if (path.resolve(parsed.sessionFile) !== want) continue;
    }
    entries.push(parsed);
  }
  entries.sort((a, b) => a.timestamp - b.timestamp);
  return entries;
}
