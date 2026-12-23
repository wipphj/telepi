import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sumSessionUsage, fmtTokens, fmtPct } from '../src/usage.js';

test('sumSessionUsage: 只累加 assistant 且带 usage 的消息', () => {
  const msgs = [
    { role: 'user' },
    { role: 'assistant', usage: { input: 100, output: 50, cacheRead: 900, totalTokens: 1050, cost: { total: 0.01 } } },
    { role: 'assistant' }, // 无 usage（例如纯 tool 调用消息）
    { role: 'assistant', usage: { input: 0, output: 20, cacheRead: 0, cacheWrite: 10, totalTokens: 30, cost: { total: 0.002 } } },
    { role: 'tool', usage: { input: 999, totalTokens: 999, cost: { total: 9 } } }, // 非 assistant，忽略
  ];
  const u = sumSessionUsage(msgs);
  assert.equal(u.input, 100);
  assert.equal(u.output, 70);
  assert.equal(u.cacheRead, 900);
  assert.equal(u.cacheWrite, 10);
  assert.equal(u.totalTokens, 1080);
  assert.equal(u.turns, 2);
  assert.ok(Math.abs(u.costUSD - 0.012) < 1e-9, `cost=${u.costUSD}`);
  // 900 / (900 + 100) = 0.9
  assert.ok(Math.abs(u.cacheHitRate - 0.9) < 1e-9, `rate=${u.cacheHitRate}`);
});

test('sumSessionUsage: 空会话全零，缓存率不除零', () => {
  const u = sumSessionUsage([]);
  assert.deepEqual(
    { ...u },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUSD: 0, costFromProviderUSD: 0, costEstimatedUSD: 0, turns: 0, cacheHitRate: 0 }
  );
});

test('sumSessionUsage: 区分提供商账单与目录估算费用', () => {
  const u = sumSessionUsage([
    // provider 上报账单
    { role: 'assistant', usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.02, totalFromProvider: true } } },
    // 目录估算（缺省 totalFromProvider）
    { role: 'assistant', usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.03 } } },
    // 显式 false 也算估算
    { role: 'assistant', usage: { input: 0, output: 1, totalTokens: 1, cost: { total: 0.01, totalFromProvider: false } } },
  ]);
  assert.ok(Math.abs(u.costUSD - 0.06) < 1e-9, `cost=${u.costUSD}`);
  assert.ok(Math.abs(u.costFromProviderUSD - 0.02) < 1e-9, `provider=${u.costFromProviderUSD}`);
  assert.ok(Math.abs(u.costEstimatedUSD - 0.04) < 1e-9, `estimated=${u.costEstimatedUSD}`);
  assert.ok(Math.abs(u.costFromProviderUSD + u.costEstimatedUSD - u.costUSD) < 1e-9);
});

test('sumSessionUsage: 只有缓存读时命中率 100%', () => {
  const u = sumSessionUsage([
    { role: 'assistant', usage: { input: 0, output: 5, cacheRead: 5000, totalTokens: 5005, cost: { total: 0.001 } } },
  ]);
  assert.equal(u.cacheHitRate, 1);
});

test('fmtTokens / fmtPct 格式', () => {
  assert.equal(fmtTokens(999), '999');
  assert.equal(fmtTokens(1234), '1.2k');
  assert.equal(fmtTokens(1_234_567), '1.23M');
  assert.equal(fmtPct(0.9004), '90.0%');
  assert.equal(fmtPct(0), '0.0%');
});
