import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  USD_TO_CNY,
  calculateMessageCost,
  dateKeyShanghai,
  emptyDayCost,
  formatCostFooter,
  formatCny,
  isPeakTime,
  startOfShanghaiDay,
  summarizeCost,
  type BillingMessage,
} from '../src/billing.js';

// 2026-12-22 周二（非节假日）
const tue = (hour: number, minute = 0) => Date.UTC(2026, 11, 22, hour - 8, minute);

test('isPeakTime: 工作日高峰/午休/晚间边界', () => {
  assert.equal(isPeakTime(tue(9, 0)), true);
  assert.equal(isPeakTime(tue(11, 59)), true);
  assert.equal(isPeakTime(tue(12, 0)), false);
  assert.equal(isPeakTime(tue(13, 59)), false);
  assert.equal(isPeakTime(tue(14, 0)), true);
  assert.equal(isPeakTime(tue(17, 59)), true);
  assert.equal(isPeakTime(tue(18, 0)), false);
  assert.equal(isPeakTime(tue(20, 0)), false);
  assert.equal(isPeakTime(tue(8, 59)), false);
});

test('isPeakTime: 周末与法定节假日全天空闲', () => {
  const saturday = Date.UTC(2026, 11, 26, 2, 0); // 2026-12-26 周六 10:00 +08
  assert.equal(isPeakTime(saturday), false);
  const sundayMakeup = Date.UTC(2026, 0, 4, 2, 0); // 2026-01-04 周日（调休上班）10:00
  assert.equal(isPeakTime(sundayMakeup), false);
  const holiday = Date.UTC(2027, 0, 1, 2, 0); // 2027-01-01 元旦 周五 10:00
  assert.equal(isPeakTime(holiday), false);
  const holidaySpring = Date.UTC(2027, 1, 5, 2, 0); // 2027-02-05 春节 周五 10:00
  assert.equal(isPeakTime(holidaySpring), false);
});

test('dateKeyShanghai / startOfShanghaiDay', () => {
  assert.equal(dateKeyShanghai(tue(10)), '2026-12-22');
  assert.equal(dateKeyShanghai(Date.UTC(2026, 11, 22, 16, 30)), '2026-12-23'); // 00:30 +08
  assert.equal(startOfShanghaiDay(tue(10)), Date.UTC(2026, 11, 21, 16, 0));
});

function msg(ts: number, opts: Partial<BillingMessage> = {}): BillingMessage {
  return {
    role: 'assistant',
    provider: 'deepseek',
    model: 'deepseek-flash',
    timestamp: ts,
    usage: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 },
    ...opts,
  };
}

test('calculateMessageCost: deepseek-flash 高峰/空闲官方 RMB 价', () => {
  const peak = calculateMessageCost(msg(tue(10)));
  assert.equal(peak.estimated, false);
  assert.equal(peak.tier, 'peak');
  assert.ok(Math.abs(peak.cny - 10.04) < 1e-9); // 2 + 8 + 0.04

  const offpeak = calculateMessageCost(msg(tue(20)));
  assert.equal(offpeak.estimated, false);
  assert.equal(offpeak.tier, 'offpeak');
  assert.ok(Math.abs(offpeak.cny - 5.02) < 1e-9); // 1 + 4 + 0.02

  const holiday = calculateMessageCost(msg(Date.UTC(2027, 0, 1, 2, 0)));
  assert.equal(holiday.tier, 'offpeak');
});

test('calculateMessageCost: 非 deepseek-flash 标估算并按汇率折 RMB', () => {
  const m = msg(tue(10), {
    provider: 'amd',
    model: 'Qwen3.8-Flash-Next',
    usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 1 } },
  });
  const c = calculateMessageCost(m);
  assert.equal(c.estimated, true);
  assert.equal(c.exactCny, 0);
  assert.ok(Math.abs(c.cny - USD_TO_CNY) < 1e-9);

  assert.equal(calculateMessageCost({ role: 'user', timestamp: tue(10) }).cny, 0);
  assert.equal(calculateMessageCost({ role: 'assistant', timestamp: tue(10) }).cny, 0);
});

test('summarizeCost: 混合精确与估算', () => {
  const messages: BillingMessage[] = [
    msg(tue(10)),
    msg(tue(20)),
    msg(tue(11), {
      provider: 'amd',
      model: 'other',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 2 } },
    }),
    { role: 'user', timestamp: tue(10) },
  ];
  const sum = summarizeCost(messages);
  assert.equal(sum.turns, 3);
  assert.equal(sum.peakTurns, 1);
  assert.equal(sum.offpeakTurns, 1);
  assert.ok(Math.abs(sum.exactCny - 15.06) < 1e-9);
  assert.ok(Math.abs(sum.estimatedCny - 2 * USD_TO_CNY) < 1e-9);
  assert.ok(Math.abs(sum.cny - (15.06 + 2 * USD_TO_CNY)) < 1e-9);
  assert.equal(sum.input, 2_000_000);
  assert.equal(sum.output, 2_000_000);
});

test('formatCny / formatCostFooter', () => {
  assert.equal(formatCny(0.01234), '¥0.0123');
  assert.equal(formatCny(123.456), '¥123.46');
  const day = { ...emptyDayCost(), cny: 1.6, exactCny: 1.6 };
  assert.equal(
    formatCostFooter(
      { ...emptyDayCost(), turns: 1, cny: 0.0123, exactCny: 0.0123 },
      day
    ),
    '💰 本次 ¥0.0123 · 今日 ¥1.6000'
  );
  const estTurn = { ...emptyDayCost(), turns: 1, cny: 0.1, estimatedCny: 0.1 };
  const estDay = { ...emptyDayCost(), cny: 1.6, exactCny: 1.5, estimatedCny: 0.1 };
  assert.equal(
    formatCostFooter(estTurn, estDay),
    '💰 本次 ≈¥0.1000（估算） · 今日 ¥1.6000（含估算）'
  );
});
