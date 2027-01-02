// 会话与定时提醒操作
import { state } from './state.js';
import { api } from './api.js';
import { toast, confirmDialog, promptDialog, closeSidebar, isDesktop } from './ui.js';
import { applyState, refreshAll, refreshSchedules } from './data.js';
import { renderSessions, scrollActiveSessionIntoView } from './sessions.js';
import { sessionLabel } from './util.js';

function maybeCloseSidebar() {
  if (!isDesktop()) closeSidebar();
}

export async function switchSession(session) {
  if (state.running) {
    toast('当前有任务运行中，无法切换会话');
    return;
  }
  if (session.file === state.activeFile) {
    maybeCloseSidebar();
    return;
  }
  try {
    const data = await api('/api/session/switch', {
      method: 'POST',
      body: JSON.stringify({ file: session.fileName }),
    });
    applyState(data);
    maybeCloseSidebar();
    await refreshAll();
    scrollActiveSessionIntoView();
    toast('已切换当前会话（Telegram 同步）');
  } catch (err) {
    toast(err.message || '切换会话失败');
  }
}

export async function renameSession(session) {
  const input = await promptDialog({
    title: '重命名会话',
    message: '输入新的会话名称，留空将恢复自动摘要。',
    confirmText: '保存',
    tone: 'primary',
    input: { value: session.name || '', placeholder: '会话名称' },
  });
  if (input === null) return;
  try {
    await api('/api/session/rename', {
      method: 'POST',
      body: JSON.stringify({ file: session.fileName, name: input }),
    });
    await refreshAll();
    toast(input.trim() ? '已重命名会话' : '已恢复自动摘要');
  } catch (err) {
    toast(err.message || '重命名失败');
  }
}

export async function archiveSession(session, archived) {
  const target = typeof archived === 'boolean' ? archived : !session.archived;
  try {
    await api('/api/session/archive', {
      method: 'POST',
      body: JSON.stringify({ file: session.fileName, archived: target }),
    });
    session.archived = target;
    renderSessions();
    toast(target ? '已归档会话（内容保留，可随时展开）' : '已取消归档');
  } catch (err) {
    toast(err.message || '归档失败');
  }
}

export async function deleteSession(session) {
  const ok = await confirmDialog({
    title: '删除会话',
    message: `确定删除会话「${sessionLabel(session)}」吗？`,
    note: session.active
      ? '当前会话删除后将自动开启新会话，此操作不可恢复。建议优先使用归档保留。'
      : '此操作不可恢复。建议优先使用归档保留。',
    confirmText: '删除会话',
  });
  if (!ok) return;
  try {
    const data = await api('/api/session/delete', {
      method: 'POST',
      body: JSON.stringify({ file: session.fileName }),
    });
    if (data.startedNew && typeof data.activeFile === 'string') {
      state.activeFile = data.activeFile;
    }
    maybeCloseSidebar();
    await refreshAll();
    toast(data.startedNew ? '已删除当前会话并开启新会话' : '已删除会话');
  } catch (err) {
    toast(err.message || '删除失败');
  }
}

export async function newSession() {
  if (state.running) {
    toast('当前有任务运行中，无法新建会话');
    return;
  }
  try {
    const data = await api('/api/session/new', { method: 'POST', body: '{}' });
    applyState(data);
    maybeCloseSidebar();
    await refreshAll();
    toast('已开启全新会话');
  } catch (err) {
    toast(err.message || '新建会话失败');
  }
}

export async function stopTask() {
  try {
    await api('/api/stop', { method: 'POST', body: '{}' });
    toast('正在中断当前任务…');
  } catch (err) {
    toast(err.message || '停止失败');
  }
}

export async function scheduleAction(action, id) {
  try {
    const data = await api('/api/schedules', {
      method: 'POST',
      body: JSON.stringify({ action, id }),
    });
    if (Array.isArray(data.jobs)) state.schedules = data.jobs;
    renderSchedules();
    toast('已更新定时提醒');
  } catch (err) {
    toast(err.message || '操作失败');
  }
}

export async function scheduleDelete(job) {
  const ok = await confirmDialog({
    title: '删除定时提醒',
    message: `确定删除定时提醒「${job.text}」吗？`,
    note: '删除后不再触发。',
    confirmText: '删除',
  });
  if (ok) scheduleAction('remove', job.id);
}

// 供事件通道在 schedule_changed 时使用
export { refreshSchedules };
