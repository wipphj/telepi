import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebServer } from '../src/web.js';
import { EventBus, type TelepiEvent } from '../src/event-bus.js';
import { DailyUsageStore } from '../src/daily-usage.js';
import type { Config } from '../src/config.js';
import type { FileLogger } from '../src/logger.js';
import type { AgentBridge } from '../src/agent.js';
import type { TelegramDaemon } from '../src/daemon.js';
import type { ApprovalBroker } from '../src/approval.js';
import type { ReminderScheduler } from '../src/scheduler.js';

const noopLogger = { log: () => undefined } as unknown as FileLogger;

function makeSessionDir(count = 5): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-web-perf-'));
  const file = path.join(dir, 'a.jsonl');
  const base = Date.UTC(2026, 11, 22, 2, 0);
  const lines: unknown[] = [
    { type: 'session', id: 'sid-perf', timestamp: '2026-12-22T01:00:00.000Z', cwd: '/home/evan/Code/telepi' },
  ];
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    lines.push({
      type: 'message',
      message: {
        role: isUser ? 'user' : 'assistant',
        timestamp: base + i * 1000,
        content: [{ type: 'text', text: isUser ? `用户消息 ${i}` : `助手回复 ${i}` }],
      },
    });
  }
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { dir, file };
}

interface Stubs {
  bridge: AgentBridge;
  daemon: TelegramDaemon;
  approvals: ApprovalBroker;
  scheduler: ReminderScheduler;
  events: EventBus;
}

function makeStubs(file: string): Stubs {
  const events = new EventBus();
  const bridge = {
    get sessionFile() {
      return file;
    },
    sessionId: 'sid-perf',
    get isRunning() {
      return false;
    },
    getStatus() {
      return {
        sessionFile: file,
        sessionId: 'sid-perf',
        messageCount: 4,
        model: { provider: 'deepseek', id: 'deepseek-flash' },
        usage: { totalTokens: 1234, input: 1000, output: 200, cacheRead: 34, turns: 2, cacheHitRate: 0.03, costUSD: 0.01 },
      };
    },
    getBillingMessages() {
      return [];
    },
  } as unknown as AgentBridge;
  const daemon = {} as unknown as TelegramDaemon;
  const approvals = { pendingList: () => [] } as unknown as ApprovalBroker;
  const scheduler = { list: () => [] } as unknown as ReminderScheduler;
  return { bridge, daemon, approvals, scheduler, events };
}

async function startWeb(
  dir: string,
  file: string,
  stubs: Stubs
): Promise<{ web: WebServer; base: string }> {
  const config = {
    webHost: '127.0.0.1',
    webPort: 0,
    webToken: 'test-token',
    commandLogFile: path.join(dir, 'commands.jsonl'),
  } as unknown as Config;
  const dailyUsage = new DailyUsageStore(path.join(dir, 'usage-daily.json'), noopLogger);
  dailyUsage.load();
  const web = new WebServer({
    config,
    logger: noopLogger,
    bridge: stubs.bridge,
    daemon: stubs.daemon,
    approvals: stubs.approvals,
    scheduler: stubs.scheduler,
    dailyUsage,
    events: stubs.events,
    ownerChatId: 1,
    sessionDir: dir,
  });
  await web.start();
  return { web, base: `http://127.0.0.1:${web.port}` };
}

test('Web 性能: 静态资源 ETag/304、gzip 与模块路径白名单', async () => {
  const { dir, file } = makeSessionDir();
  const stubs = makeStubs(file);
  const { web, base } = await startWeb(dir, file, stubs);
  try {
    const first = await fetch(`${base}/app.js`);
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-type') ?? '', /javascript/);
    const etag = first.headers.get('etag');
    assert.ok(etag, '应有 ETag');
    await first.text();

    const cached = await fetch(`${base}/app.js`, { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);

    const gz = await fetch(`${base}/app.js`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers.get('content-encoding'), 'gzip');
    assert.match(await gz.text(), /telepi/);

    const mod = await fetch(`${base}/js/markdown.js`);
    assert.equal(mod.status, 200);
    assert.match(mod.headers.get('content-type') ?? '', /javascript/);

    const manifest = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(manifest.status, 200);

    const bad = await fetch(`${base}/js/..%2f..%2fetc%2fpasswd`);
    assert.equal(bad.status, 404);
    const bad2 = await fetch(`${base}/js/nope.js`);
    assert.equal(bad2.status, 404);
  } finally {
    await web.stop();
  }
});

test('Web 性能: /api/messages 分页（limit/before/hasMore/total）', async () => {
  const { dir, file } = makeSessionDir(5);
  const stubs = makeStubs(file);
  const { web, base } = await startWeb(dir, file, stubs);
  const headers = { Authorization: 'Bearer test-token' };
  try {
    const full = (await (
      await fetch(`${base}/api/messages?limit=50`, { headers })
    ).json()) as {
      messages: Array<{ text: string }>;
      total: number;
      before: number;
      hasMore: boolean;
    };
    assert.equal(full.total, 5);
    assert.equal(full.messages.length, 5);
    assert.equal(full.hasMore, false);
    assert.equal(full.before, 0);

    const page1 = (await (
      await fetch(`${base}/api/messages?limit=2`, { headers })
    ).json()) as typeof full;
    assert.equal(page1.messages.length, 2);
    assert.equal(page1.total, 5);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.before, 3);
    assert.deepEqual(
      page1.messages.map((m) => m.text),
      full.messages.slice(3).map((m) => m.text)
    );

    const page2 = (await (
      await fetch(`${base}/api/messages?limit=2&before=3`, { headers })
    ).json()) as typeof full;
    assert.equal(page2.messages.length, 2);
    assert.equal(page2.hasMore, true);
    assert.equal(page2.before, 1);

    const page3 = (await (
      await fetch(`${base}/api/messages?limit=2&before=1`, { headers })
    ).json()) as typeof full;
    assert.equal(page3.messages.length, 1);
    assert.equal(page3.hasMore, false);
    assert.equal(page3.before, 0);
  } finally {
    await web.stop();
  }
});

test('Web 性能: SSE delta 合批且不越过后续事件顺序', async () => {
  const { dir, file } = makeSessionDir();
  const stubs = makeStubs(file);
  const { web, base } = await startWeb(dir, file, stubs);
  const controller = new AbortController();
  try {
    const res = await fetch(`${base}/api/events?token=test-token`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (pattern: RegExp, timeoutMs = 1500): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      while (!pattern.test(text) && Date.now() < deadline) {
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise<{ value: undefined; done: true }>((resolve) =>
            setTimeout(() => resolve({ value: undefined, done: true }), 100)
          ),
        ]);
        if (done) break;
        if (value) text += decoder.decode(value, { stream: true });
      }
      return text;
    };
    await readUntil(/"type":"state"/);

    stubs.events.emit({ type: 'delta', turnId: 't1', kind: 'text', delta: 'a' });
    stubs.events.emit({ type: 'delta', turnId: 't1', kind: 'text', delta: 'b' });
    stubs.events.emit({ type: 'delta', turnId: 't1', kind: 'text', delta: 'c' });
    const afterDeltas = await readUntil(/"delta":"abc"/);
    const deltaEventCount = (afterDeltas.match(/"type":"delta"/g) ?? []).length;
    assert.equal(deltaEventCount, 1, '同一窗口内的 delta 应合并为一个事件');

    stubs.events.emit({ type: 'delta', turnId: 't2', kind: 'text', delta: 'x' });
    stubs.events.emit({
      type: 'tool_start',
      turnId: 't2',
      id: 'tc-1',
      name: 'read',
      summary: 'a.txt',
      timestamp: Date.now(),
    });
    const afterTool = await readUntil(/"type":"tool_start"/);
    const deltaIdx = afterTool.lastIndexOf('"delta":"x"');
    const toolIdx = afterTool.indexOf('"type":"tool_start"');
    assert.ok(deltaIdx >= 0 && toolIdx > deltaIdx, 'delta 应在非 delta 事件之前 flush');

    // 收尾：确保事件格式合法
    const events = afterTool
      .split('\n\n')
      .filter((chunk) => chunk.startsWith('data: '))
      .map((chunk) => JSON.parse(chunk.slice(6)) as TelepiEvent);
    assert.ok(events.some((e) => e.type === 'tool_start'));
  } finally {
    controller.abort();
    await web.stop();
  }
});
