/**
 * 会话用量统计（纯函数，无 SDK 依赖，便于单测）
 *
 * 数据来源：Pi SDK 的 assistant message 都携带 usage 字段
 *   usage: { input, output, cacheRead, cacheWrite, totalTokens, cost: { total } }
 * 只有 assistant 消息带 usage；user / tool 消息没有。
 */

export interface SessionUsage {
  /** 计费输入 token（未命中缓存部分） */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 累计 token 总量（按每条消息自报的 totalTokens 求和） */
  totalTokens: number;
  /** 累计费用（美元，SDK 给出的最优总价：provider 上报账单优先，否则目录估算） */
  costUSD: number;
  /** 其中由 provider 实际上报的账单部分（usage.cost.totalFromProvider === true） */
  costFromProviderUSD: number;
  /** 其中按 models.json 目录价估算的部分 */
  costEstimatedUSD: number;
  /** 产生 usage 的 assistant 消息条数 */
  turns: number;
  /** 缓存命中率：cacheRead / (cacheRead + input)，无输入时为 0 */
  cacheHitRate: number;
}

export type UsageCarrier = {
  role?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: {
      total?: number;
      /** true 表示 cost.total 是 provider 上报的账单，false/缺省表示目录估算 */
      totalFromProvider?: boolean;
    };
  };
};

export function sumSessionUsage(messages: readonly UsageCarrier[]): SessionUsage {
  const acc: SessionUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costUSD: 0,
    costFromProviderUSD: 0,
    costEstimatedUSD: 0,
    turns: 0,
    cacheHitRate: 0,
  };
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.usage) continue;
    const u = m.usage;
    acc.input += u.input ?? 0;
    acc.output += u.output ?? 0;
    acc.cacheRead += u.cacheRead ?? 0;
    acc.cacheWrite += u.cacheWrite ?? 0;
    acc.totalTokens += u.totalTokens ?? 0;
    const cost = u.cost?.total ?? 0;
    acc.costUSD += cost;
    if (u.cost?.totalFromProvider) acc.costFromProviderUSD += cost;
    else acc.costEstimatedUSD += cost;
    acc.turns += 1;
  }
  const promptish = acc.input + acc.cacheRead;
  acc.cacheHitRate = promptish > 0 ? acc.cacheRead / promptish : 0;
  return acc;
}

/** token 数量人类可读：1234 -> 1.2k，1234567 -> 1.23M */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function fmtUSD(v: number): string {
  return `$${v.toFixed(4)}`;
}
