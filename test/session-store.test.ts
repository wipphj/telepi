import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendSessionName,
  deleteSessionFile,
  formatToolArgs,
  formatToolResult,
  listSessions,
  readSessionMessages,
  resolveSessionFile,
  sanitizeSessionName,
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
    { type: 'session', id: 'sid-1', timestamp: '2026-12-22T01:00:00.000Z', cwd: '/home/evan/Code/telepi' },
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
        toolCallId: 't1',
        isError: true,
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
  const toolCall = assistant.toolCalls?.[0];
  assert.equal(toolCall?.name, 'read');
  assert.equal(toolCall?.id, 't1');
  assert.equal(toolCall?.args, JSON.stringify({ path: 'a.txt' }, null, 2));
  assert.equal(toolCall?.result, 'tool result');
  assert.equal(toolCall?.isError, true);
  assert.equal(assistant.text, '这是回答');
  // 两个 assistant 消息都在同一 user turn 内：2M 新输入 * ¥2/M = ¥4
  assert.ok(assistant.turnCost);
  assert.equal(assistant.turnCost.turns, 2);
  assert.ok(Math.abs(assistant.turnCost.cny - 4) < 1e-9);
  assert.equal(assistant.turnDateKey, '2026-12-22');
});

test('formatToolArgs / formatToolResult: 供实时推送与历史读取共用', () => {
  const args = formatToolArgs({ path: 'a.txt', nested: { n: 1 } });
  assert.equal(args.summary, JSON.stringify({ path: 'a.txt', nested: { n: 1 } }));
  assert.equal(args.args, JSON.stringify({ path: 'a.txt', nested: { n: 1 } }, null, 2));
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.deepEqual(formatToolArgs(circular), { summary: '', args: '' });
  assert.equal(formatToolArgs(undefined).summary, '{}');

  assert.equal(formatToolResult('plain text'), 'plain text');
  assert.equal(
    formatToolResult({ content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] }),
    'line1line2'
  );
  assert.equal(formatToolResult({ content: [] }), '');
  assert.equal(formatToolResult(null), '');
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


test('listSessions: 读取 session_info 自定义会话名（最新覆盖、空值清除）', () => {
  const dir = tmpSessions();
  const file = writeSession(dir, 'named.jsonl', [
    { type: 'session', id: 'sid-n', timestamp: '2026-12-22T00:00:00Z' },
    { type: 'session_info', id: 'e1', parentId: null, timestamp: '2026-12-22T00:01:00Z', name: '旧名字' },
    { type: 'session_info', id: 'e2', parentId: 'e1', timestamp: '2026-12-22T00:02:00Z', name: ' 新名字 ' },
    { type: 'message', message: { role: 'user', timestamp: 1790000000000, content: '你好' } },
  ]);
  let meta = listSessions(dir, file)[0]!;
  assert.equal(meta.name, '新名字');
  assert.match(meta.summary, /你好/);
  assert.equal(meta.active, true);

  // 追加空名字 → 清除自定义名
  appendSessionName(file, '');
  meta = listSessions(dir, file)[0]!;
  assert.equal(meta.name, undefined);
  assert.equal(meta.summary, meta.summary);
});

test('appendSessionName / deleteSessionFile: 保持 JSONL 格式、会话树 id 链与缓存刷新', () => {
  const dir = tmpSessions();
  const file = writeSession(dir, 'x.jsonl', [
    { type: 'session', id: 'sid-x', timestamp: '2026-12-22T00:00:00Z' },
    { type: 'message', id: 'abc12345', parentId: null, timestamp: '2026-12-22T00:01:00Z', message: { role: 'user', content: 'hi' } },
  ]);
  assert.equal(sanitizeSessionName(' a\nb  '), 'a b');
  appendSessionName(file, '我的会话');
  const lines = fs.readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  const info = lines[lines.length - 1]!;
  assert.equal(info.type, 'session_info');
  assert.equal(info.name, '我的会话');
  assert.equal(info.parentId, 'abc12345');
  assert.equal(typeof info.id, 'string');
  assert.equal(listSessions(dir, file)[0]!.name, '我的会话');

  deleteSessionFile(file);
  assert.equal(fs.existsSync(file), false);
  assert.equal(listSessions(dir, file).length, 0);
});

test('listSessions: 追加写入时增量解析，半行等待写入完成后再计入', () => {
  const dir = tmpSessions();
  const file = writeSession(dir, 'inc.jsonl', [
    { type: 'session', id: 'sid-inc', timestamp: '2026-12-22T00:00:00Z' },
    { type: 'message', message: { role: 'user', timestamp: 1790000000000, content: '第一条' } },
  ]);
  let meta = listSessions(dir, file)[0]!;
  assert.equal(meta.messageCount, 1);
  assert.equal(meta.userMessageCount, 1);
  assert.match(meta.summary, /第一条/);

  // 追加一条不完整半行：不应计入
  fs.appendFileSync(
    file,
    '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"回'
  );
  meta = listSessions(dir, file)[0]!;
  assert.equal(meta.messageCount, 1);

  // 补完该行并追加新一轮 user 消息
  fs.appendFileSync(file, '复内容"}]}}');
  fs.appendFileSync(
    file,
    '\n' +
      JSON.stringify({
        type: 'message',
        message: { role: 'user', timestamp: 1790000001000, content: '第二条' },
      }) +
      '\n'
  );
  meta = listSessions(dir, file)[0]!;
  assert.equal(meta.messageCount, 3);
  assert.equal(meta.userMessageCount, 2);
  // summary 保持首条用户消息
  assert.match(meta.summary, /第一条/);

  // 改名（追加 session_info）同样走增量路径
  appendSessionName(file, '增量改名');
  meta = listSessions(dir, file)[0]!;
  assert.equal(meta.name, '增量改名');
  assert.equal(meta.messageCount, 3);
});

test('listSessions: 无结尾换行的完整记录也能解析（首次读取）', () => {
  const dir = tmpSessions();
  const file = path.join(dir, 'no-newline.jsonl');
  const lines = [
    { type: 'session', id: 'sid-nn', timestamp: '2026-12-22T00:00:00Z' },
    { type: 'message', message: { role: 'user', timestamp: 1790000000000, content: '没有结尾换行' } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'));
  const meta = listSessions(dir, file)[0]!;
  assert.equal(meta.messageCount, 1);
  assert.match(meta.summary, /没有结尾换行/);
});
