import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebServer } from '../src/web.js';
import { EventBus, type TelepiEvent } from '../src/event-bus.js';
import { DailyUsageStore } from '../src/daily-usage.js';
import { appendCommandEntry } from '../src/command-log.js';
import type { Config } from '../src/config.js';
import type { FileLogger } from '../src/logger.js';
import type { AgentBridge } from '../src/agent.js';
import type { TelegramDaemon } from '../src/daemon.js';
import type { ApprovalBroker } from '../src/approval.js';
import type { ReminderScheduler } from '../src/scheduler.js';

const noopLogger = { log: () => undefined } as unknown as FileLogger;

function makeSessionDir(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-web-'));
  const file = path.join(dir, 'a.jsonl');
  const peakTs = Date.UTC(2026, 11, 22, 2, 0);
  const lines = [
    { type: 'session', id: 'sid-a', timestamp: '2026-12-22T01:00:00.000Z', cwd: '/home/evan/telepi' },
    {
      type: 'message',
      message: {
        role: 'user',
        timestamp: peakTs,
        content: [{ type: 'text', text: '你好' }],
      },
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        timestamp: peakTs + 1000,
        provider: 'deepseek',
        model: 'deepseek-flash',
        content: [{ type: 'text', text: '你好，有什么可以帮你？' }],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { dir, file };
}

interface Stubs {
  bridge: AgentBridge;
  daemon: TelegramDaemon;
  approvals: ApprovalBroker;
  scheduler: ReminderScheduler;
  events: EventBus;
  enqueued: Array<{ text: string; images: unknown[] }>;
  switched: string[];
  stopped: number;
  resolvedApprovals: Array<{ id: string; approve: boolean }>;
  bridgeState: { sessionFile: string; running: boolean; cleared: number };
}

function makeStubs(sessionDir: string, file: string): Stubs {
  const events = new EventBus();
  const enqueued: Array<{ text: string; images: unknown[] }> = [];
  const switched: string[] = [];
  const resolvedApprovals: Array<{ id: string; approve: boolean }> = [];
  const bridgeState = { sessionFile: file, running: false, cleared: 0 };

  const bridge = {
    get sessionFile() {
      return bridgeState.sessionFile;
    },
    sessionId: 'sid-a',
    get isRunning() {
      return bridgeState.running;
    },
    getStatus() {
      return {
        sessionFile: bridgeState.sessionFile,
        sessionId: 'sid-a',
        messageCount: 2,
        model: { provider: 'deepseek', id: 'deepseek-flash' },
      };
    },
    getBillingMessages() {
      return [];
    },
    async switchSession(p: string) {
      bridgeState.sessionFile = p;
      switched.push(p);
      return { cancelled: false, sessionFile: p };
    },
    async clear() {
      bridgeState.cleared += 1;
      return { cancelled: false, newSessionFile: path.join(sessionDir, 'new.jsonl') };
    },
  } as unknown as AgentBridge;

  const daemon = {
    enqueueWebPrompt(text: string, options: { images?: unknown[] } = {}) {
      enqueued.push({ text, images: options.images ?? [] });
      return { ok: true as const };
    },
    requestStop() {
      const was = bridgeState.running;
      bridgeState.running = false;
      return was;
    },
    async runWebCommand(text: string) {
      const entry = {
        id: 'cmd-1',
        text,
        output: '📊 **/status**',
        timestamp: Date.now(),
        sessionFile: bridgeState.sessionFile,
        source: 'web' as const,
      };
      return { ok: true as const, output: entry.output, entry };
    },
  } as unknown as TelegramDaemon;

  const approvals = {
    pendingList() {
      return [];
    },
    resolve(id: string, approve: boolean) {
      resolvedApprovals.push({ id, approve });
      return true;
    },
  } as unknown as ApprovalBroker;

  const scheduler = {
    list() {
      return [];
    },
    remove(id: string) {
      return { ok: true, job: { id, text: 'x' } };
    },
    setEnabled(id: string) {
      return { ok: true, job: { id, text: 'x', enabled: true } };
    },
  } as unknown as ReminderScheduler;

  return {
    bridge,
    daemon,
    approvals,
    scheduler,
    events,
    enqueued,
    switched,
    stopped: 0,
    resolvedApprovals,
    bridgeState,
  };
}

async function startWeb(
  sessionDir: string,
  file: string,
  stubs: Stubs,
  token = 'test-token'
): Promise<{ web: WebServer; base: string; dailyUsage: DailyUsageStore }> {
  const config = {
    webHost: '127.0.0.1',
    webPort: 0,
    webToken: token,
    commandLogFile: path.join(sessionDir, 'commands.jsonl'),
  } as unknown as Config;
  const dailyUsage = new DailyUsageStore(path.join(sessionDir, 'usage-daily.json'), noopLogger);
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
    ownerChatId: 220204354,
    sessionDir,
  });
  await web.start();
  const base = `http://127.0.0.1:${web.port}`;
  return { web, base, dailyUsage };
}

test('Web: 认证、静态页与状态接口', async () => {
  const { dir, file } = makeSessionDir();
  const stubs = makeStubs(dir, file);
  const { web, base } = await startWeb(dir, file, stubs);
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /telepi/);

    const noAuth = await fetch(`${base}/api/state`);
    assert.equal(noAuth.status, 401);

    const auth = await fetch(`${base}/api/state`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(auth.status, 200);
    const state = (await auth.json()) as Record<string, unknown>;
    assert.equal(state.ok, true);
    assert.equal(state.activeFile, file);
    assert.equal(state.ownerChatId, 220204354);

    const queryAuth = await fetch(`${base}/api/state?token=test-token`);
    assert.equal(queryAuth.status, 200);
  } finally {
    await web.stop();
  }
});

test('Web: 历史会话列表、消息解析与路径穿越防护', async () => {
  const { dir, file } = makeSessionDir();
  const stubs = makeStubs(dir, file);
  const { web, base } = await startWeb(dir, file, stubs);
  try {
    const headers = { Authorization: 'Bearer test-token' };
    const listRes = await fetch(`${base}/api/sessions`, { headers });
    const list = (await listRes.json()) as { sessions: Array<Record<string, unknown>> };
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0]!.active, true);
    assert.match(String(list.sessions[0]!.summary), /你好/);

    const msgRes = await fetch(`${base}/api/messages`, { headers });
    const data = (await msgRes.json()) as {
      messages: Array<Record<string, unknown>>;
      isActive: boolean;
    };
    assert.equal(data.isActive, true);
    assert.equal(data.messages.length, 2);
    assert.match(String(data.messages[1]!.footer), /💰 本次 ¥2\.0000/);

    const bad = await fetch(`${base}/api/messages?file=../${path.basename(dir)}`, { headers });
    assert.equal(bad.status, 400);
  } finally {
    await web.stop();
  }
});

test('Web: 发送 prompt（文本/图片校验）、切换会话与新建/停止', async () => {
  const { dir, file } = makeSessionDir();
  const other = path.join(dir, 'b.jsonl');
  fs.writeFileSync(other, JSON.stringify({ type: 'session', id: 'sid-b', timestamp: '2026-12-22T00:00:00Z' }) + '\n');
  const stubs = makeStubs(dir, file);
  const { web, base } = await startWeb(dir, file, stubs);
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  try {
    // 空消息拒绝
    const empty = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '  ' }),
    });
    assert.equal(empty.status, 400);

    // 图片 MIME 校验
    const badImg = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '看图', images: [{ mimeType: 'text/plain', data: 'AAAA' }] }),
    });
    assert.equal(badImg.status, 400);

    // 正常文本 + 图片，同时切换到 b.jsonl
    const ok = await fetch(`${base}/api/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '看图说话',
        images: [{ mimeType: 'image/png', data: 'AAAA' }],
        sessionFile: 'b.jsonl',
      }),
    });
    assert.equal(ok.status, 200);
    assert.equal(stubs.enqueued.length, 1);
    assert.equal(stubs.enqueued[0]!.text, '看图说话');
    assert.equal(stubs.enqueued[0]!.images.length, 1);
    assert.deepEqual(stubs.switched, [other]);

    // 运行中禁止切换/新建
    stubs.bridgeState.running = true;
    const swRes = await fetch(`${base}/api/session/switch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ file: 'a.jsonl' }),
    });
    assert.equal(swRes.status, 409);
    const newRes = await fetch(`${base}/api/session/new`, { method: 'POST', headers, body: '{}' });
    assert.equal(newRes.status, 409);

    // 停止
    const stopRes = await fetch(`${base}/api/stop`, { method: 'POST', headers, body: '{}' });
    const stopData = (await stopRes.json()) as { stopped: boolean };
    assert.equal(stopData.stopped, true);

    // 停止后新建成功
    const newOk = await fetch(`${base}/api/session/new`, { method: 'POST', headers, body: '{}' });
    assert.equal(newOk.status, 200);
    assert.equal(stubs.bridgeState.cleared, 1);

    // 审批 & 定时任务 API
    const apRes = await fetch(`${base}/api/approval`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'abc', approve: true }),
    });
    assert.equal(apRes.status, 200);
    assert.deepEqual(stubs.resolvedApprovals, [{ id: 'abc', approve: true }]);

    const schRes = await fetch(`${base}/api/schedules`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'disable', id: 'j1' }),
    });
    assert.equal(schRes.status, 200);
  } finally {
    await web.stop();
  }
});

test('Web: SSE 推送状态与事件', async () => {
  const { dir, file } = makeSessionDir();
  const stubs = makeStubs(dir, file);
  const { web, base } = await startWeb(dir, file, stubs);
  const controller = new AbortController();
  try {
    const res = await fetch(`${base}/api/events?token=test-token`, {
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (pattern: RegExp, timeoutMs = 1500): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      while (!pattern.test(text) && Date.now() < deadline) {
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise<{ value: undefined; done: true }>((resolve) =>
            setTimeout(() => resolve({ value: undefined, done: true }), 200)
          ),
        ]);
        if (done) break;
        if (value) text += decoder.decode(value, { stream: true });
      }
      return text;
    };
    const initial = await readUntil(/"type":"state"/);
    assert.match(initial, /"type":"state"/);

    const event: TelepiEvent = {
      type: 'approval_requested',
      approval: {
        id: 'a1',
        toolName: 'bash',
        reason: '测试',
        preview: 'rm -rf /tmp/x',
        chatId: 1,
        expiresAt: Date.now() + 5000,
      },
    };
    stubs.events.emit(event);
    const after = await readUntil(/"type":"approval_requested"/);
    assert.match(after, /"toolName":"bash"/);
    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    controller.abort();
    await web.stop();
  }
});


test('Web: /api/command 返回并广播指令记录，/api/messages 合并历史命令输出', async () => {
  const { dir, file } = makeSessionDir();
  const stubs = makeStubs(dir, file);
  const { web, base } = await startWeb(dir, file, stubs);
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  try {
    const res = await fetch(`${base}/api/command`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '/status' }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { ok: boolean; output: string; entry: Record<string, unknown> };
    assert.equal(data.ok, true);
    assert.match(data.output, /status/);
    assert.equal(data.entry.id, 'cmd-1');

    appendCommandEntry(path.join(dir, 'commands.jsonl'), {
      id: 'cmd-2',
      text: '/session',
      output: '当前会话文件',
      timestamp: Date.now() + 1000,
      sessionFile: file,
      source: 'web',
    });
    const msgRes = await fetch(`${base}/api/messages`, { headers });
    const msgData = (await msgRes.json()) as { messages: Array<Record<string, unknown>> };
    assert.equal(msgData.messages.length, 4);
    const cmdMsgs = msgData.messages.filter(
      (m) => m.text === '/session' || m.text === '当前会话文件'
    );
    assert.equal(cmdMsgs.length, 2);
  } finally {
    await web.stop();
  }
});


test('Web: 历史消息的今日费用按时间顺序累计到该消息', async () => {
  const { dir, file } = makeSessionDir();
  const t1 = Date.UTC(2026, 11, 22, 2, 0);
  const t2 = Date.UTC(2026, 11, 22, 3, 0);
  const lines = [
    { type: 'session', id: 'sid-cum', timestamp: '2026-12-22T01:00:00Z', cwd: '/home/evan/telepi' },
    { type: 'message', message: { role: 'user', timestamp: t1, content: [{ type: 'text', text: '第一轮' }] } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        timestamp: t1 + 1000,
        provider: 'deepseek',
        model: 'deepseek-flash',
        content: [{ type: 'text', text: '回复一' }],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    },
    { type: 'message', message: { role: 'user', timestamp: t2, content: [{ type: 'text', text: '第二轮' }] } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        timestamp: t2 + 1000,
        provider: 'deepseek',
        model: 'deepseek-flash',
        content: [{ type: 'text', text: '回复二' }],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const stubs = makeStubs(dir, file);
  const { web, base } = await startWeb(dir, file, stubs);
  try {
    const res = await fetch(`${base}/api/messages`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    const data = (await res.json()) as { messages: Array<Record<string, unknown>> };
    const assistants = data.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistants.length, 2);
    assert.match(String(assistants[0]!.footer), /本次 ¥2\.0000 · 今日 ¥2\.0000/);
    assert.match(String(assistants[1]!.footer), /本次 ¥2\.0000 · 今日 ¥4\.0000/);
  } finally {
    await web.stop();
  }
});
