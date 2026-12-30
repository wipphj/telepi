import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { planMessagePatch as planMessagePatchModule } from '../web/js/patch.js';

// 前端模块化后直接 import 纯逻辑模块；requestResumeRefresh 仍从 data.js 提取做去重单测
const dataSource = fs.readFileSync(path.resolve(process.cwd(), 'web/js/data.js'), 'utf8');

const planMessagePatch = planMessagePatchModule as (
  prev: string[],
  next: string[]
) => { mode: string; keep: number };

test('planMessagePatch: 签名完全一致时跳过重渲染', () => {
  assert.deepEqual(planMessagePatch(['a', 'b'], ['a', 'b']), { mode: 'noop', keep: 2 });
});

test('planMessagePatch: 仅在尾部追加时复用已有 DOM', () => {
  assert.deepEqual(planMessagePatch(['a', 'b'], ['a', 'b', 'c', 'd']), {
    mode: 'patch',
    keep: 2,
  });
});

test('planMessagePatch: 空历史追加首批消息时走增量补尾', () => {
  assert.deepEqual(planMessagePatch([], ['a']), { mode: 'patch', keep: 0 });
});

test('planMessagePatch: 最后一条内容变化（如连续 assistant 合并）只替换尾部', () => {
  assert.deepEqual(planMessagePatch(['a', 'b'], ['a', 'b2']), { mode: 'patch', keep: 1 });
});

test('planMessagePatch: 中途变化或历史缩短时全量重建，保证顺序和内容正确', () => {
  assert.deepEqual(planMessagePatch(['a', 'b', 'c'], ['a', 'x', 'y']), {
    mode: 'full',
    keep: 0,
  });
  assert.deepEqual(planMessagePatch(['a', 'b'], ['a']), { mode: 'full', keep: 0 });
  assert.deepEqual(planMessagePatch(['a'], []), { mode: 'full', keep: 0 });
});

test('requestResumeRefresh: visibilitychange 与 SSE 重连在窗口期内只刷新一次', async () => {
  const start = dataSource.indexOf('const RESUME_REFRESH_DEDUPE_MS = 5000;');
  const end = dataSource.indexOf('\n  return resumeRefreshPromise;', start);
  assert.ok(start >= 0 && end > start, '未能定位 requestResumeRefresh');
  const code = dataSource
    .slice(start, end + '\n  return resumeRefreshPromise;\n}'.length)
    .replace('export function requestResumeRefresh', 'function requestResumeRefresh');

  let now = 1_000_000;
  const FakeDate = { now: () => now };
  let calls = 0;
  let release: (() => void) | null = null;
  const refreshAll = () => {
    calls += 1;
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  const requestResumeRefresh = new Function(
    'refreshAll',
    'Date',
    `${code}\nreturn requestResumeRefresh;`
  )(refreshAll, FakeDate) as () => Promise<void>;

  const first = requestResumeRefresh();
  const second = requestResumeRefresh(); // 并发触发复用同一个请求
  assert.equal(calls, 1);
  assert.equal(first, second);
  release!();
  await first;

  await requestResumeRefresh(); // 5 秒窗口内不再重复刷新
  assert.equal(calls, 1);

  now += 5001;
  const third = requestResumeRefresh();
  assert.equal(calls, 2);
  release!();
  await third;
});
