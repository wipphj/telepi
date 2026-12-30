import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBridge } from '../src/agent.js';
import type { FileLogger } from '../src/logger.js';

const noopLogger = { log: () => undefined } as unknown as FileLogger;

test('switchSession: 传 cwdOverride（忽略 session header 里可能过期的 cwd）', async () => {
  const bridge = new AgentBridge(noopLogger);
  const calls: Array<{ file: string; options?: { cwdOverride?: string } }> = [];
  const fakeSession = {
    sessionFile: '/tmp/sessions/s1.jsonl',
    sessionId: 's1',
    bindExtensions: async () => undefined,
    subscribe: () => () => undefined,
  };
  (bridge as unknown as { cwd: string | null }).cwd = '/home/evan/Code/telepi';
  (bridge as unknown as { runtime: unknown }).runtime = {
    switchSession: async (file: string, options?: { cwdOverride?: string }) => {
      calls.push({ file, options });
      return { cancelled: false };
    },
    session: fakeSession,
  };

  const res = await bridge.switchSession('/tmp/sessions/s1.jsonl');

  assert.deepEqual(calls, [
    { file: '/tmp/sessions/s1.jsonl', options: { cwdOverride: '/home/evan/Code/telepi' } },
  ]);
  assert.equal(res.cancelled, false);
  assert.equal(res.sessionFile, '/tmp/sessions/s1.jsonl');
});
