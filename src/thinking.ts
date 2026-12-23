/**
 * 思考级别自动判断（纯函数，无 SDK 依赖）
 *
 * 目标：把「一刀切 high」换成「按消息复杂度选 low / medium / high」，省掉简单消息里
 * 白白烧掉的思考 token，同时让复杂任务仍然拿满思考预算。
 *
 * 设计原则：
 * - 本地规则，零额外 API 调用（不产生延迟、不花钱）
 * - 结果可解释（返回 reason，写审计日志，便于事后调规则）
 * - 保守：拿不准就给 medium；明确复杂的给 high
 */

export type AutoThinkingLevel = 'low' | 'medium' | 'high';

export interface ThinkingDecision {
  level: AutoThinkingLevel;
  /** 人类可读的判断依据，写日志/排查用 */
  reason: string;
  /** 规则打分，便于调参 */
  score: number;
}

/** 复杂任务的信号词（中英混合，覆盖常见开发诉求） */
const COMPLEX_PATTERNS: Array<[RegExp, string]> = [
  [/为什么|怎么会|原理|机制|底层|本质/, '追问原理'],
  [/排查|定位|诊断|debug|troubleshoot|根因|root cause/i, '排查问题'],
  [/重构|refactor|设计|架构|architect|方案|权衡|trade-?off/i, '设计/重构'],
  [/优化|性能|benchmark|基准|吞吐|延迟|latency/i, '性能优化'],
  [/分析|评估|对比|调研|research|investigate|compare/i, '分析对比'],
  [/实现|implement|写一个|从头|完整代码|加上|新增|添加|改成|改造|接入/, '实现功能'],
  [/```/, '带代码块'],
  [/第一步|步骤|然后.{0,40}接着|之后.{0,30}再/, '多步骤任务'],
  [/并发|缓存|一致性|事务|迁移|部署|systemd|nginx|docker/i, '运维/系统话题'],
];

/** 简单消息信号：确认、催促、单步操作 */
const SIMPLE_PATTERNS: Array<[RegExp, string]> = [
  [/^(好|好的|好滴|ok|okay|嗯|收到|行|可以|谢谢|感谢|thx|thanks)[\s!！。.~]*$/i, '纯确认'],
  [/^(继续|然后呢|接着|下一步|go on|continue|next)[\s!！。.~]*$/i, '催促继续'],
  [/^\/(model|new|stop|compress|status|session|clear)\b/, '纯指令'],
  [/^(重启|再试一次|重跑|rerun|retry)/i, '简单操作'],
];

/** 续跑信号：上一轮是 high 且这句是"继续"，应当延续高思考 */
const CONTINUATION = /^(继续|然后|接着|下一步|go on|continue|next)/i;

export interface ClassifyOptions {
  /** 上一轮实际生效的思考级别（用于"延续 high"） */
  previousLevel?: string;
  /** 当前模型支持的级别，用于降级选择 */
  available?: readonly string[];
}

/**
 * 判断本条消息应当使用的思考级别。
 *
 * 打分：复杂信号 +1/条（同类只加一次），长度/问号/代码块额外加权；明确简单 -3。
 * 阈值：>=2 → high，>=1 → medium，<1 → low。
 */
export function classifyThinking(text: string, opts: ClassifyOptions = {}): ThinkingDecision {
  const t = (text ?? '').trim();
  let score = 0;
  const hits: string[] = [];

  // 2) 续跑：上一轮 high，这句只是"继续" → 保持 high
  if (opts.previousLevel === 'high' && CONTINUATION.test(t) && t.length <= 60) {
    return { level: clamp('high', opts.available), reason: '延续上一轮高思考', score: 2 };
  }

  // 1) 明确的简单消息：直接短路，避免被长度/关键词误判
  for (const [re, label] of SIMPLE_PATTERNS) {
    if (re.test(t) && t.length <= 40) {
      return { level: clamp('low', opts.available), reason: label, score: -3 };
    }
  }

  // 3) 复杂信号
  for (const [re, label] of COMPLEX_PATTERNS) {
    if (re.test(t)) {
      score += 1;
      hits.push(label);
    }
  }

  // 4) 结构性加权
  if (t.length >= 300) {
    score += 1;
    hits.push('长文本');
  } else if (t.length >= 120) {
    score += 1;
    hits.push('中等长度');
  }
  const questions = (t.match(/[?？]/g) ?? []).length;
  if (questions >= 2) {
    score += 1;
    hits.push('多问题');
  }

  const level: AutoThinkingLevel = score >= 2 ? 'high' : score >= 1 ? 'medium' : 'low';
  const reason = hits.length > 0 ? hits.join('+') : '无明显信号';
  return { level: clamp(level, opts.available), reason, score };
}

/** 按模型能力降级：优先 high → medium → low → minimal → none */
const FALLBACK_ORDER = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'];

function clamp(level: AutoThinkingLevel, available?: readonly string[]): AutoThinkingLevel {
  if (!available || available.length === 0) return level;
  if (available.includes(level)) return level;
  const want = FALLBACK_ORDER.indexOf(level);
  // 先向下找（更省），找不到再向上
  for (let i = want + 1; i < FALLBACK_ORDER.length; i++) {
    const cand = FALLBACK_ORDER[i];
    if (cand && available.includes(cand)) return cand as AutoThinkingLevel;
  }
  for (let i = want - 1; i >= 0; i--) {
    const cand = FALLBACK_ORDER[i];
    if (cand && available.includes(cand)) return cand as AutoThinkingLevel;
  }
  return level;
}
