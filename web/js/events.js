// SSE 连接与事件分发
import { state } from './state.js';
import { setConnectionStatus, setConnectingStatus, toast } from './ui.js';
import {
  applyState,
  refreshAll,
  refreshState,
  refreshSessions,
  refreshSchedules,
  requestResumeRefresh,
} from './data.js';
import { appendUserMessage, renderCommandEntry, removeEmptyState } from './messages.js';
import { applyDelta, toolStart, toolResult, finishTurn } from './stream.js';
import { renderApprovals } from './approvals.js';
import { closeApprovalNote, pageInForeground } from './notify.js';
import { notifyNewContent } from './scroll.js';
import { formatTime } from './util.js';

export function handleEvent(ev) {
  switch (ev.type) {
    case 'state': {
      applyState(ev.state);
      break;
    }
    case 'user_message': {
      // 优先认领本地乐观气泡（按 FIFO 匹配相同文本），避免重复渲染两条；
      // 事件可能先于 POST /api/prompt 的响应到达，所以只依赖乐观队列，不再依赖请求时序。
      const idx = state.optimistic.findIndex((p) => p.text === ev.text);
      if (idx >= 0) {
        const [pending] = state.optimistic.splice(idx, 1);
        if (pending.timeEl && ev.timestamp) {
          pending.timeEl.textContent = formatTime(ev.timestamp);
        }
        notifyNewContent();
      } else {
        removeEmptyState();
        appendUserMessage({
          text: ev.text,
          timestamp: ev.timestamp,
          images: [],
        });
      }
      break;
    }
    case 'delta': {
      applyDelta(ev);
      break;
    }
    case 'tool_start': {
      toolStart(ev);
      break;
    }
    case 'tool_result': {
      toolResult(ev);
      break;
    }
    case 'turn_finished': {
      finishTurn(ev);
      refreshState()
        .then(() => refreshSessions())
        .catch(() => {});
      break;
    }
    case 'session_changed': {
      refreshAll().catch(() => {});
      break;
    }
    case 'approval_requested': {
      if (ev.approval) {
        state.approvals = state.approvals.filter((a) => a.id !== ev.approval.id);
        state.approvals.push(ev.approval);
        renderApprovals();
        // 页面在前台时审批卡片已直接显示，不再弹 toast 遮挡；后台时提示一下
        if (!pageInForeground()) toast(`⚠️ 工具 ${ev.approval.toolName} 等待确认`, 4000);
      }
      break;
    }
    case 'approval_decided': {
      state.approvals = state.approvals.filter((a) => a.id !== ev.id);
      closeApprovalNote(ev.id);
      renderApprovals();
      break;
    }
    case 'schedule_changed': {
      refreshSchedules().catch(() => {});
      break;
    }
    case 'command_executed': {
      if (ev.entry) renderCommandEntry(ev.entry);
      break;
    }
    default:
      break;
  }
}

// 初次连接宽限期：超过此时间仍未连上才显示断线横幅，避免 F5 刷新时闪红条
const CONNECT_GRACE_MS = 2000;
let connectGraceTimer = null;

function clearConnectGraceTimer() {
  if (connectGraceTimer) {
    clearTimeout(connectGraceTimer);
    connectGraceTimer = null;
  }
}

export function connectSSE() {
  if (state.es) state.es.close();
  clearConnectGraceTimer();
  const url = `/api/events?token=${encodeURIComponent(state.token)}`;
  const es = new EventSource(url);
  state.es = es;
  state.sseOnline = false;
  const openedOnce = state.sseOpenedOnce;
  if (openedOnce) {
    // 已经连上过：重连期间直接显示重连状态
    setConnectionStatus(false);
  } else {
    setConnectingStatus();
    connectGraceTimer = setTimeout(() => {
      connectGraceTimer = null;
      if (state.es === es && !state.sseOnline) setConnectionStatus(false);
    }, CONNECT_GRACE_MS);
  }
  es.onopen = () => {
    clearConnectGraceTimer();
    const isReconnect = state.sseOpenedOnce;
    state.sseOpenedOnce = true;
    state.sseOnline = true;
    setConnectionStatus(true);
    // telepi 重启/网络断开后 EventSource 会自动重连；重连成功时重新拉取会话/消息，补齐断线期间错过的事件
    if (isReconnect) {
      requestResumeRefresh().catch(() => {});
    }
  };
  es.onmessage = (msg) => {
    try {
      handleEvent(JSON.parse(msg.data));
    } catch {
      /* ignore malformed */
    }
  };
  es.onerror = () => {
    state.sseOnline = false;
    if (state.sseOpenedOnce || !connectGraceTimer) setConnectionStatus(false);
    else setConnectingStatus();
  };
}

export function closeSSE() {
  clearConnectGraceTimer();
  if (state.es) {
    state.es.close();
    state.es = null;
  }
  state.sseOnline = false;
}
