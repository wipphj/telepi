import { isChinaHoliday } from './china-holidays.js';

/** 非 deepseek 官方模型：USD 估算转 RMB 的汇率（models.json 价格为 USD） */
export const USD_TO_CNY = 7.2;

export interface CnyRates {
  /** 元 / 百万 tokens */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** deepseek-flash 官方 RMB 单价（元/百万 tokens，见 DeepSeek 定价页） */
export const DEEPSEEK_FLASH_RATES: { peak: CnyRates; offpeak: CnyRates } = {
  peak: { input: 2, output: 8, cacheRead: 0.04, cacheWrite: 0 },
  offpeak: { input: 1, output: 4, cacheRead: 0.02, cacheWrite: 0 },
};

export interface BillingUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: {
    total?: number;
    totalFromProvider?: boolean;
  };
}

export interface BillingMessage {
  role?: string;
  provider?: string;
  model?: string;
  timestamp?: number;
  usage?: BillingUsage;
}

export interface MessageCost {
  cny: number;
  exactCny: number;
  estimatedCny: number;
  estimated: boolean;
  tier?: 'peak' | 'offpeak';
}

export interface CostSummary {
  cny: number;
  exactCny: number;
  estimatedCny: number;
  turns: number;
  peakTurns: number;
  offpeakTurns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface DayCost {
  cny: number;
  exactCny: number;
  estimatedCny: number;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface ShanghaiParts {
  year: number;
  month: number;
  day: number;
  weekday: string;
  hour: number;
  minute: number;
}

const shanghaiFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function getShanghaiParts(ms: number): ShanghaiParts {
  const parts = shanghaiFormatter.formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    weekday: get('weekday'),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
  };
}

/** 上海时区日期键 YYYY-MM-DD */
export function dateKeyShanghai(ms: number): string {
  const p = getShanghaiParts(ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** 上海时区当天 00:00 对应的 epoch ms */
export function startOfShanghaiDay(ms: number): number {
  const p = getShanghaiParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day) - 8 * 60 * 60 * 1000;
}

/**
 * 是否高峰计费时段（北京时间）：
 * 周一至周五 09:00-12:00、14:00-18:00；法定节假日和周末（含补班周末）全天空闲。
 */
export function isPeakTime(ms: number, holidays: ReadonlySet<string> = new Set()): boolean {
  const p = getShanghaiParts(ms);
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const key = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  if (isChinaHoliday(key) || holidays.has(key)) return false;
  const minutes = p.hour * 60 + p.minute;
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60);
}

function isDeepseekFlash(msg: BillingMessage): boolean {
  const provider = (msg.provider ?? '').toLowerCase();
  const model = (msg.model ?? '').toLowerCase();
  return provider === 'deepseek' && (model === 'deepseek-flash' || model === 'deepseek-v4-flash');
}

/** 计算单条 assistant 消息的 RMB 费用 */
export function calculateMessageCost(msg: BillingMessage, now: number = Date.now()): MessageCost {
  if (msg.role !== 'assistant' || !msg.usage) {
    return { cny: 0, exactCny: 0, estimatedCny: 0, estimated: false };
  }
  const u = msg.usage;
  if (isDeepseekFlash(msg)) {
    const ts = typeof msg.timestamp === 'number' && msg.timestamp > 0 ? msg.timestamp : now;
    const tier: 'peak' | 'offpeak' = isPeakTime(ts) ? 'peak' : 'offpeak';
    const rates = DEEPSEEK_FLASH_RATES[tier];
    const cny =
      ((u.input ?? 0) * rates.input +
        (u.output ?? 0) * rates.output +
        (u.cacheRead ?? 0) * rates.cacheRead +
        (u.cacheWrite ?? 0) * rates.cacheWrite) /
      1_000_000;
    return { cny, exactCny: cny, estimatedCny: 0, estimated: false, tier };
  }
  const usd = u.cost?.total ?? 0;
  const cny = usd * USD_TO_CNY;
  return { cny, exactCny: 0, estimatedCny: cny, estimated: true };
}

function emptySummary(): CostSummary {
  return {
    cny: 0,
    exactCny: 0,
    estimatedCny: 0,
    turns: 0,
    peakTurns: 0,
    offpeakTurns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

/** 汇总一批消息的费用（非 assistant/无 usage 消息忽略） */
export function summarizeCost(messages: readonly BillingMessage[], now: number = Date.now()): CostSummary {
  const sum = emptySummary();
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.usage) continue;
    const cost = calculateMessageCost(msg, now);
    const u = msg.usage;
    sum.turns += 1;
    sum.cny += cost.cny;
    sum.exactCny += cost.exactCny;
    sum.estimatedCny += cost.estimatedCny;
    if (cost.tier === 'peak') sum.peakTurns += 1;
    else if (cost.tier === 'offpeak') sum.offpeakTurns += 1;
    sum.input += u.input ?? 0;
    sum.output += u.output ?? 0;
    sum.cacheRead += u.cacheRead ?? 0;
    sum.cacheWrite += u.cacheWrite ?? 0;
  }
  return sum;
}

export function summarizeMessagesToDayCost(
  messages: readonly BillingMessage[],
  now: number = Date.now()
): DayCost {
  const s = summarizeCost(messages, now);
  return {
    cny: s.cny,
    exactCny: s.exactCny,
    estimatedCny: s.estimatedCny,
    turns: s.turns,
    input: s.input,
    output: s.output,
    cacheRead: s.cacheRead,
    cacheWrite: s.cacheWrite,
  };
}

export function emptyDayCost(): DayCost {
  return {
    cny: 0,
    exactCny: 0,
    estimatedCny: 0,
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

export function formatCny(cny: number): string {
  if (cny >= 100) return `¥${cny.toFixed(2)}`;
  return `¥${cny.toFixed(4)}`;
}

/** 每条回复下方的费用 footer */
export function formatCostFooter(turn: CostSummary, day: DayCost): string {
  const turnText =
    turn.estimatedCny > 0
      ? `≈${formatCny(turn.cny)}（估算）`
      : formatCny(turn.cny);
  const dayText = day.estimatedCny > 0 ? `${formatCny(day.cny)}（含估算）` : formatCny(day.cny);
  return `💰 本次 ${turnText} · 今日 ${dayText}`;
}
