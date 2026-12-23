import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listSessions,
  readSessionMessages,
  resolveSessionFile,
} from '../src/session-store.js';

function tmpSessions(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-session-store-'));
}

function writeSession(dir: string, fileName: string, lines: unknown[]): string {
  const p = path.join(dir, fileName);
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

test('listSessions / readSessionMessages: 解析元数据、消息、图片与每轮费用', () => {
  const dir = tmpSessions();
  const peakTs = Date.UTC(2026, 11, 22, 2, 0); // 2026-12-22 10:00 +08（高峰）
  const file = writeSession(dir, 's1.jsonl', [
    { type: 'session', id: 'sid-1', timestamp: '2026-12-22T01:00:00.000Z', cwd: '/home/evan/telepi' },
    {
      type: 'message',
      timestamp: '2026-12-22T02:00:00.000Z',
      message: {
        role: 'user',
        timestamp: peakTs,
        content: [
          { type: 'text', text: '看看这张图' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
      },
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        timestamp: peakTs,
        provider: 'deepseek',
        model: 'deepseek-flash',
        content: [
          { type: 'thinking', thinking: '先思考' },
          { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'a.txt' } },
        ],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    },
    {
      type: 'message',
      message: {
        role: 'toolResult',
        timestamp: peakTs + 1000,
        content: [{ type: 'text', text: 'tool result' }],
      },
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        timestamp: peakTs + 2000,
        provider: 'deepseek',
        model: 'deepseek-flash',
        content: [{ type: 'text', text: '这是回答' }],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    },
  ]);

  const sessions = listSessions(dir, file);
  assert.equal(sessions.length, 1);
  const meta = sessions[0]!;
  assert.equal(meta.id, 'sid-1');
  assert.equal(meta.messageCount, 3); // user + 2 assistant（不含 toolResult/system）
  assert.equal(meta.userMessageCount, 1);
  assert.match(meta.summary, /看看这张图/);
  assert.equal(meta.active, true);

  const messages = readSessionMessages(file);
  // 同一 user turn 的两次 assistant 调用合并为一条
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.role, 'user');
  assert.equal(messages[0]!.text, '看看这张图');
  assert.equal(messages[0]!.images?.[0]?.mimeType, 'image/png');
  const assistant = messages[1]!;
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.thinking, '先思考');
  assert.equal(assistant.toolCalls?.[0]?.name, 'read');
  assert.equal(assistant.text, '这是回答');
  // 两个 assistant 消息都在同一 user turn 内：2M 新输入 * ¥2/M = ¥4
  assert.ok(assistant.turnCost);
  assert.equal(assistant.turnCost.turns, 2);
  assert.ok(Math.abs(assistant.turnCost.cny - 4) < 1e-9);
  assert.equal(assistant.turnDateKey, '2026-12-22');
});

test('resolveSessionFile: 只允许目录内 .jsonl，拒绝路径穿越', () => {
  const dir = tmpSessions();
  const file = writeSession(dir, 'ok.jsonl', [
    { type: 'session', id: 's', timestamp: '2026-12-22T00:00:00Z' },
  ]);

  const ok = resolveSessionFile(dir, 'ok.jsonl');
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(path.resolve(ok.path), path.resolve(file));

  for (const bad of ['../ok.jsonl', '/etc/passwd', 'sub/ok.jsonl', 'ok.txt', '', 'x\0.jsonl']) {
    const res = resolveSessionFile(dir, bad);
    assert.equal(res.ok, false, `应拒绝：${bad}`);
  }
  assert.equal(resolveSessionFile(dir, 'missing.jsonl').ok, false);
});
