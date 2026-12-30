// 工具审批卡片（悬浮层）与处理
import { state } from './state.js';
import { api } from './api.js';
import { els, toast } from './ui.js';
import { notifyPendingApprovals, closeApprovalNote } from './notify.js';

export function renderApprovals() {
  document.title = state.approvals.length > 0
    ? `(${state.approvals.length}) ⚠️ 需要确认 - telepi`
    : 'telepi';
  els.approvals.classList.toggle('hidden', state.approvals.length === 0);
  els.app.classList.toggle('has-approvals', state.approvals.length > 0);
  els.approvals.innerHTML = '';
  for (const ap of state.approvals) {
    const card = document.createElement('div');
    card.className = 'approval-card';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', `需要确认：${ap.toolName}`);
    const title = document.createElement('div');
    title.className = 'approval-title';
    title.textContent = `⚠️ 需要确认：${ap.toolName}`;
    const reason = document.createElement('div');
    reason.className = 'approval-reason';
    reason.textContent = ap.reason || '';
    const preview = document.createElement('div');
    preview.className = 'approval-preview';
    preview.textContent = ap.preview || '';
    const actions = document.createElement('div');
    actions.className = 'approval-actions';
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.className = 'btn-allow';
    allow.textContent = '允许';
    allow.addEventListener('click', () => resolveApproval(ap.id, true));
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'btn-deny';
    deny.textContent = '拒绝';
    deny.addEventListener('click', () => resolveApproval(ap.id, false));
    actions.appendChild(allow);
    actions.appendChild(deny);
    card.appendChild(title);
    card.appendChild(reason);
    card.appendChild(preview);
    card.appendChild(actions);
    els.approvals.appendChild(card);
  }
  notifyPendingApprovals();
}

export async function resolveApproval(id, approve) {
  try {
    await api('/api/approval', {
      method: 'POST',
      body: JSON.stringify({ id, approve }),
    });
    state.approvals = state.approvals.filter((a) => a.id !== id);
    await closeApprovalNote(id);
    renderApprovals();
  } catch (err) {
    toast(err.message || '审批失败');
  }
}
