// telepi Web 前端入口（原生 ES Module，无构建链）
import { state } from './js/state.js';
import { api, setUnauthorizedHandler, reportClientLog } from './js/api.js';
import {
  els,
  initUi,
  toast,
  isSidebarVisible,
} from './js/ui.js';
import { initScroll } from './js/scroll.js';
import { initMessageDelegation, setMessageHandlers } from './js/messages.js';
import {
  refreshAll,
  refreshSessions,
  refreshSchedules,
  loadEarlierMessages,
  requestResumeRefresh,
} from './js/data.js';
import {
  switchSession,
  renameSession,
  archiveSession,
  deleteSession,
  newSession,
  stopTask,
  scheduleAction,
  scheduleDelete,
} from './js/actions.js';
import {
  setSidebarHandlers,
  scrollActiveSessionIntoView,
  renderSessions,
} from './js/sessions.js';
import { initComposer, setPromptText, retryPrompt } from './js/composer.js';
import { connectSSE, closeSSE } from './js/events.js';
import {
  notifySupported,
  updateNotifyBtn,
  requestNotify,
  registerServiceWorker,
  notifyPendingApprovals,
} from './js/notify.js';
import { debounce } from './js/util.js';

function logout(message) {
  state.token = '';
  localStorage.removeItem('telepi_token');
  closeSSE();
  state.sseOpenedOnce = false;
  els.app.classList.add('hidden');
  els.login.classList.remove('hidden');
  els.loginError.textContent = message || '';
  els.loginToken.value = '';
  els.loginToken.focus();
}

async function login(token) {
  state.token = String(token || '').trim();
  if (!state.token) return;
  els.loginError.textContent = '';
  try {
    await api('/api/state');
    localStorage.setItem('telepi_token', state.token);
    els.login.classList.add('hidden');
    els.app.classList.remove('hidden');
    await bootstrap();
  } catch (err) {
    els.app.classList.add('hidden');
    els.login.classList.remove('hidden');
    if (err && err.status === 401) {
      els.loginError.textContent = 'token 不正确';
    } else {
      els.loginError.textContent = (err && err.message) || '连接失败';
    }
  }
}

async function bootstrap() {
  reportClientLog('page_loaded', {
    secure: window.isSecureContext,
    permission: notifySupported() ? Notification.permission : 'unsupported',
    sw: 'serviceWorker' in navigator,
    hidden: document.hidden,
  });
  if (notifySupported()) registerServiceWorker();
  await refreshAll();
  connectSSE();
}

function wireEvents() {
  els.loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    login(els.loginToken.value);
  });

  els.newSession.addEventListener('click', newSession);
  els.stopBtn.addEventListener('click', stopTask);
  els.notifyBtn.addEventListener('click', requestNotify);

  // 侧栏打开时刷新会话与提醒列表；打开后把当前会话滚动到可见位置
  els.menuBtn.addEventListener('click', () => {
    if (!isSidebarVisible()) return;
    refreshSessions()
      .then(() => scrollActiveSessionIntoView())
      .catch(() => {});
    refreshSchedules().catch(() => {});
  });
  els.search.addEventListener(
    'input',
    debounce(() => {
      state.search = els.search.value;
      renderSessions();
    }, 150)
  );

  document.addEventListener('visibilitychange', () => {
    if (!state.token || els.app.classList.contains('hidden')) return;
    if (document.hidden) {
      notifyPendingApprovals();
    } else if (!state.sseOnline) {
      // SSE 在线时事件已实时同步，无需重复拉取全量历史；仅断线时补刷新
      requestResumeRefresh().catch(() => {});
    }
  });
  window.addEventListener('blur', () => {
    if (!state.token || els.app.classList.contains('hidden')) return;
    notifyPendingApprovals();
  });
}

async function main() {
  setUnauthorizedHandler(() => logout('登录已失效，请重新输入 token'));
  setSidebarHandlers({
    onSwitch: switchSession,
    onRename: renameSession,
    onArchive: archiveSession,
    onDelete: deleteSession,
    onScheduleAction: scheduleAction,
    onScheduleDelete: scheduleDelete,
  });
  setMessageHandlers({
    onEdit: setPromptText,
    onRetry: retryPrompt,
    onLoadEarlier: () => {
      loadEarlierMessages().catch((err) => toast(err.message || '加载失败'));
    },
  });

  initUi();
  initScroll();
  initMessageDelegation();
  initComposer();
  wireEvents();
  updateNotifyBtn();

  const params = new URLSearchParams(location.search);
  const urlToken = params.get('token');
  if (urlToken) {
    localStorage.setItem('telepi_token', urlToken);
    params.delete('token');
    const query = params.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : ''));
  }
  const saved = localStorage.getItem('telepi_token') || '';
  if (saved) {
    // 有已保存 token 时先隐藏登录卡片，校验通过后直接进入应用，避免 F5 刷新闪一下登录页
    els.login.classList.add('hidden');
    login(saved);
  } else {
    els.loginToken.focus();
  }
}

main();

export {};
