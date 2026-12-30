// 纯工具函数（无 DOM 依赖，可在 Node 单测中直接 import）

/** FNV-1a 32 位哈希 + 长度，用于给长文本生成廉价签名 */
export function hashString(str) {
  const s = String(str ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${s.length.toString(36)}-${(h >>> 0).toString(36)}`;
}

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatCny(n) {
  const v = Number(n) || 0;
  return `¥${v >= 100 ? v.toFixed(2) : v.toFixed(4)}`;
}

export function sessionLabel(session) {
  if (!session) return '';
  return session.name || session.summary || '(空会话)';
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatFullTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

export function formatTurnTokens(cost) {
  if (!cost) return '';
  const input = Number(cost.input) || 0;
  const output = Number(cost.output) || 0;
  const cacheRead = Number(cost.cacheRead) || 0;
  const totalIn = input + cacheRead;
  const hitRate = totalIn > 0 ? (cacheRead / totalIn) * 100 : 0;
  const hit = cacheRead > 0 ? `命中 ${fmtTokens(cacheRead)} (${hitRate.toFixed(1)}%)` : '命中 0';
  return `输入 ${fmtTokens(input)} · 输出 ${fmtTokens(output)} · ${hit}`;
}

export function turnCostFooter(turnCost, dayCost) {
  if (!turnCost) return '';
  const est = turnCost.estimatedCny > 0;
  const turnStr = `${est ? '≈' : ''}${formatCny(turnCost.cny)}${est ? (turnCost.exactCny > 0 ? '（含估算）' : '（估算）') : ''}`;
  const dayStr = dayCost ? `${formatCny(dayCost.cny)}${dayCost.estimatedCny > 0 ? '（含估算）' : ''}` : '';
  return dayStr ? `💰 本次 ${turnStr} · 今日 ${dayStr}` : `💰 本次 ${turnStr}`;
}

export function debounce(fn, ms = 150) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
}

/** 每个动画帧最多执行一次 */
export function rafThrottle(fn) {
  let raf = 0;
  let lastArgs = [];
  const run = () => {
    raf = 0;
    fn(...lastArgs);
  };
  const wrapped = (...args) => {
    lastArgs = args;
    if (raf) return;
    raf = requestAnimationFrame(run);
  };
  wrapped.cancel = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  return wrapped;
}
