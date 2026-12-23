import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendCommandEntry, readCommandEntries } from '../src/command-log.js';

test('command-log: 追加、解析、按会话过滤与损坏行忽略', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-cmdlog-'));
  const file = path.join(dir, 'commands.jsonl');
  const sessionA = path.join(dir, 'a.jsonl');
  const sessionB = path.join(dir, 'b.jsonl');

  appendCommandEntry(file, {
    id: '1',
    text: '/status',
    output: '📊 **/status**\n...',
    timestamp: 1000,
    sessionFile: sessionA,
    source: 'web',
  });
  appendCommandEntry(file, {
    id: '2',
    text: '/schedule list',
    output: '暂无定时提醒。',
    timestamp: 2000,
    sessionFile: sessionB,
    source: 'tg',
  });
  fs.appendFileSync(file, 'not-json\n{"broken":true}\n');
  appendCommandEntry(file, {
    id: '3',
    text: '/session',
    output: '当前会话',
    timestamp: 3000,
    sessionFile: sessionA,
    source: 'web',
  });

  const all = readCommandEntries(file);
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((e) => e.id), ['1', '2', '3']);
  const onlyA = readCommandEntries(file, sessionA);
  assert.deepEqual(onlyA.map((e) => e.id), ['1', '3']);
  assert.equal(readCommandEntries(undefined).length, 0);
  assert.equal(readCommandEntries(path.join(dir, 'missing.jsonl')).length, 0);
});
