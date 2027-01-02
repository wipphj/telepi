// 侧栏会话列表（keyed diff + 按时间分组）与定时提醒列表
import { state } from './state.js';
import { els } from './ui.js';
import { sessionLabel, formatTime, formatFullTime } from './util.js';

let handlers = {
  onSwitch: () => {},
  onRename: () => {},
  onArchive: () => {},
  onDelete: () => {},
  onScheduleAction: () => {},
  onScheduleDelete: () => {},
};

export function setSidebarHandlers(next) {
  handlers = { ...handlers, ...next };
}

const sessionNodes = new Map(); // key -> { el, sig }

function sessionMatches(s, q) {
  if (!q) return true;
  return (
    (s.name || '').toLowerCase().includes(q) ||
    (s.summary || '').toLowerCase().includes(q) ||
    (s.id || '').toLowerCase().includes(q) ||
    (s.fileName || '').toLowerCase().includes(q)
  );
}

function createSessionItem() {
  const item = document.createElement('div');
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'session-open';
  const summary = document.createElement('div');
  summary.className = 's-summary';
  const meta = document.createElement('div');
  meta.className = 's-meta';
  const time = document.createElement('span');
  const count = document.createElement('span');
  const activeBadge = document.createElement('span');
  activeBadge.className = 'badge';
  activeBadge.textContent = '当前';
  const archivedBadge = document.createElement('span');
  archivedBadge.className = 'badge archived-badge';
  archivedBadge.textContent = '已归档';
  meta.appendChild(time);
  meta.appendChild(count);
  meta.appendChild(activeBadge);
  meta.appendChild(archivedBadge);
  open.appendChild(summary);
  open.appendChild(meta);
  open.addEventListener('click', () => {
    if (item.__session) handlers.onSwitch(item.__session);
  });

  const actions = document.createElement('div');
  actions.className = 'session-actions';
  const makeBtn = (text, title, cls, fn) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `session-act${cls ? ` ${cls}` : ''}`;
    btn.textContent = text;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (item.__session) fn(item.__session);
    });
    return btn;
  };
  const rename = makeBtn('✎', '重命名会话', '', (s) => handlers.onRename(s));
  const archive = makeBtn('📦', '归档会话（保留内容，仅折叠）', '', (s) => handlers.onArchive(s, !s.archived));
  const del = makeBtn('🗑', '删除会话', 'danger', (s) => handlers.onDelete(s));
  actions.appendChild(rename);
  actions.appendChild(archive);
  actions.appendChild(del);

  item.appendChild(open);
  item.appendChild(actions);
  item.__refs = { open, summary, time, count, activeBadge, archivedBadge, archive };
  return item;
}

function updateSessionItem(item, s, active) {
  const refs = item.__refs;
  const label = sessionLabel(s);
  const sig = [label, s.updatedAt || 0, s.messageCount || 0, active ? 1 : 0, s.archived ? 1 : 0].join('\u0001');
  if (item.__sig === sig) return;
  item.__sig = sig;
  item.className = `session-item${active ? ' active' : ''}${s.archived ? ' archived' : ''}`;
  refs.summary.textContent = label;
  refs.time.textContent = formatTime(s.updatedAt);
  refs.count.textContent = `${s.messageCount} 条`;
  refs.activeBadge.classList.toggle('hidden', !active);
  refs.archivedBadge.classList.toggle('hidden', !s.archived);
  refs.archive.textContent = s.archived ? '↩' : '📦';
  refs.archive.title = s.archived ? '取消归档' : '归档会话（保留内容，仅折叠）';
  refs.archive.setAttribute('aria-label', refs.archive.title);
  refs.open.title = `${s.name ? `${s.name}\n${s.summary || ''}` : s.summary || ''}\n${s.fileName || ''}`;
}

function dayGroupLabel(ts, now) {
  if (!ts) return '更早';
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const dayMs = 86_400_000;
  const start = today.getTime();
  if (ts >= start) return '今天';
  if (ts >= start - dayMs) return '昨天';
  if (ts >= start - 7 * dayMs) return '7 天内';
  return '更早';
}

function appendSessionItem(container, s, used) {
  const key = s.fileName || s.file;
  let entry = sessionNodes.get(key);
  if (!entry) {
    entry = { el: createSessionItem(), sig: '' };
    sessionNodes.set(key, entry);
  }
  entry.el.__session = s;
  updateSessionItem(entry.el, s, Boolean(s.active));
  container.appendChild(entry.el);
  used.add(key);
}

export function renderSessions() {
  const q = state.search.trim().toLowerCase();
  const list = state.sessions.filter((s) => sessionMatches(s, q));
  const normal = list.filter((s) => !s.archived);
  const archived = list.filter((s) => s.archived);
  const prevTop = els.sessionList.scrollTop;
  els.sessionList.innerHTML = '';
  if (list.length === 0) {
    const div = document.createElement('div');
    div.className = 'empty-hint';
    div.textContent = q ? '没有匹配的会话' : '暂无历史会话';
    els.sessionList.appendChild(div);
    return;
  }
  const used = new Set();
  const now = Date.now();
  const groups = new Map();
  for (const s of normal) {
    const label = dayGroupLabel(s.updatedAt, now);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(s);
  }
  for (const [label, items] of groups) {
    const groupEl = document.createElement('div');
    groupEl.className = 'session-group';
    const labelEl = document.createElement('div');
    labelEl.className = 'session-group-label';
    labelEl.textContent = label;
    groupEl.appendChild(labelEl);
    for (const s of items) appendSessionItem(groupEl, s, used);
    els.sessionList.appendChild(groupEl);
  }
  if (archived.length > 0) {
    const group = document.createElement('details');
    group.className = 'archived-group';
    group.open = q ? true : state.archivedOpen;
    group.addEventListener('toggle', () => {
      state.archivedOpen = group.open;
    });
    const summary = document.createElement('summary');
    summary.className = 'archived-summary';
    summary.textContent = `📦 已归档（${archived.length}）`;
    group.appendChild(summary);
    const body = document.createElement('div');
    body.className = 'archived-list';
    for (const s of archived) appendSessionItem(body, s, used);
    group.appendChild(body);
    els.sessionList.appendChild(group);
  }
  // 清理已不存在的会话节点
  for (const [key, entry] of sessionNodes) {
    if (!used.has(key)) {
      entry.el.remove();
      sessionNodes.delete(key);
    }
  }
  els.sessionList.scrollTop = prevTop;
}

export function scrollActiveSessionIntoView() {
  for (const entry of sessionNodes.values()) {
    if (entry.el.__session && entry.el.__session.active) {
      entry.el.scrollIntoView({ block: 'nearest' });
      return;
    }
  }
}

export function renderSchedules() {
  els.scheduleList.innerHTML = '';
  if (!state.schedules.length) {
    const div = document.createElement('div');
    div.className = 'empty-hint';
    div.textContent = '暂无定时提醒';
    els.scheduleList.appendChild(div);
    return;
  }
  for (const job of state.schedules) {
    const item = document.createElement('div');
    item.className = `schedule-item${job.enabled ? '' : ' disabled'}`;
    const text = document.createElement('div');
    text.className = 'sch-text';
    text.textContent = `⏰ ${job.text}`;
    const meta = document.createElement('div');
    meta.className = 'sch-meta';
    const next = job.nextRunAt ? formatFullTime(job.nextRunAt) : '已结束';
    meta.textContent = `${job.type} · ${job.schedule} · 下次 ${next}`;
    const actions = document.createElement('div');
    actions.className = 'schedule-actions';
    if (job.type !== 'once' || job.enabled) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.textContent = job.enabled ? '停用' : '启用';
      toggle.addEventListener('click', () =>
        handlers.onScheduleAction(job.enabled ? 'disable' : 'enable', job.id)
      );
      actions.appendChild(toggle);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = '删除';
    del.addEventListener('click', () => handlers.onScheduleDelete(job));
    actions.appendChild(del);
    item.appendChild(text);
    item.appendChild(meta);
    item.appendChild(actions);
    els.scheduleList.appendChild(item);
  }
}
