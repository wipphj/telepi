// 数据加载与全局状态同步（state / sessions / messages / schedules）
import { state } from './state.js';
import { api } from './api.js';
import { els } from './ui.js';
import { formatCny, fmtTokens, sessionLabel } from './util.js';
import { renderApprovals } from './approvals.js';
import { renderSessions, renderSchedules } from './sessions.js';
import { renderMessages } from './messages.js';

const MESSAGES_PAGE_SIZE = 80;

function updateUsageChip(usage) {
  if (!els.usageChip) return;
  if (!usage || !usage.totalTokens) {
    els.usageChip.classList.add('hidden');
    return;
  }
  els.usageChip.classList.remove('hidden');
  els.usageChip.textContent = `会话 ${fmtTokens(usage.totalTokens)} tok`;
  const input = Number(usage.input) || 0;
  const output = Number(usage.output) || 0;
  const cacheRead = Number(usage.cacheRead) || 0;
  const hitRate = Number(usage.cacheHitRate) || 0;
  const turns = Number(usage.turns) || 0;
  const cost = Number(usage.costUSD) || 0;
  els.usageChip.title =
    `会话累计：输入 ${fmtTokens(input)} · 输出 ${fmtTokens(output)} · 缓存命中 ${fmtTokens(cacheRead)} (${(hitRate * 100).toFixed(1)}%)\n` +
    `轮次 ${turns} · 费用约 $${cost.toFixed(4)}`;
}

export function applyState(s) {
  if (!s) return;
  state.running = Boolean(s.running);
  state.activeFile = s.activeFile || null;
  state.dayCost = s.dayCost || null;
  state.sessionCost = s.sessionCost || null;
  state.sessionUsage = (s.session && s.session.usage) || null;
  state.model = s.session && s.session.model ? s.session.model : null;
  if (Array.isArray(s.approvals)) {
    state.approvals = s.approvals;
  }
  if (Array.isArray(s.schedules)) {
    state.schedules = s.schedules;
  }
  if (state.activeFile) {
    const current = state.sessions.find((x) => x.file === state.activeFile);
    els.sessionTitle.textContent = current
      ? sessionLabel(current)
      : (state.activeFile.split('/').pop() || '当前会话');
  }
  const metaParts = [];
  if (state.model) metaParts.push(`${state.model.provider}/${state.model.id}`);
  if (s.session && typeof s.session.messageCount === 'number') metaParts.push(`${s.session.messageCount} 条消息`);
  if (state.activeFile) metaParts.push(state.activeFile.split('/').pop());
  els.sessionMeta.textContent = metaParts.join(' · ');
  els.dayCost.textContent = `今日 ${formatCny(state.dayCost ? state.dayCost.cny : 0)}`;
  updateUsageChip(state.sessionUsage);
  els.runningPill.classList.toggle('hidden', !state.running);
  els.stopBtn.classList.toggle('hidden', !state.running);
  renderApprovals();
}

export async function refreshState() {
  const s = await api('/api/state');
  applyState(s);
  return s;
}

export async function refreshSessions() {
  const data = await api('/api/sessions');
  state.sessions = data.sessions || [];
  state.activeFile = data.activeFile || state.activeFile;
  renderSessions();
  if (state.activeFile) {
    const cur = state.sessions.find((x) => x.file === state.activeFile);
    if (cur) els.sessionTitle.textContent = sessionLabel(cur);
  }
}

export async function refreshSchedules() {
  const data = await api('/api/schedules');
  state.schedules = data.jobs || [];
  renderSchedules();
}

export async function loadMessages(file = null, opts = {}) {
  const params = new URLSearchParams();
  if (file) params.set('file', file.split('/').pop());
  params.set('limit', String(opts.limit || MESSAGES_PAGE_SIZE));
  if (opts.before != null) params.set('before', String(opts.before));
  const data = await api(`/api/messages?${params.toString()}`);
  if (data.dayCost) state.dayCost = data.dayCost;
  els.dayCost.textContent = `今日 ${formatCny(state.dayCost ? state.dayCost.cny : 0)}`;
  if (file && file !== state.activeFile) {
    // 查看历史只读；当前实现切会话才设置 active，这里不会发生
    return;
  }
  state.messages = data.messages || [];
  state.historyStart = typeof data.before === 'number' && data.hasMore ? data.before : 0;
  state.historyTotal = typeof data.total === 'number' ? data.total : state.messages.length;
  state.historyFileKey = data.file || '';
  renderMessages(state.historyFileKey, { preserveScroll: Boolean(opts.preserveScroll) });
}

export async function loadEarlierMessages() {
  if (state.historyStart <= 0) return;
  const params = new URLSearchParams();
  const fileName = state.historyFileKey ? state.historyFileKey.split('/').pop() : '';
  if (fileName) params.set('file', fileName);
  params.set('before', String(state.historyStart));
  params.set('limit', String(MESSAGES_PAGE_SIZE));
  const data = await api(`/api/messages?${params.toString()}`);
  const older = Array.isArray(data.messages) ? data.messages : [];
  if (older.length === 0) {
    state.historyStart = 0;
    renderMessages(state.historyFileKey, {});
    return;
  }
  state.messages = [...older, ...state.messages];
  state.historyStart = data.hasMore && typeof data.before === 'number' ? data.before : 0;
  state.historyTotal = typeof data.total === 'number' ? data.total : state.messages.length;
  renderMessages(state.historyFileKey, { preserveScroll: true });
}

export async function refreshAll() {
  const s = await refreshState();
  await Promise.all([refreshSessions(), refreshSchedules()]);
  applyState(s);
  await loadMessages(null);
}

// visibilitychange 与 SSE 重连可能几乎同时发生：短时间内只发一次补刷新。
const RESUME_REFRESH_DEDUPE_MS = 5000;
let lastResumeRefreshAt = 0;
let resumeRefreshPromise = null;
export function requestResumeRefresh() {
  if (resumeRefreshPromise) return resumeRefreshPromise;
  const now = Date.now();
  if (now - lastResumeRefreshAt < RESUME_REFRESH_DEDUPE_MS) return Promise.resolve();
  lastResumeRefreshAt = now;
  resumeRefreshPromise = refreshAll()
    .catch((err) => {
      lastResumeRefreshAt = 0;
      throw err;
    })
    .finally(() => {
      resumeRefreshPromise = null;
    });
  return resumeRefreshPromise;
}
