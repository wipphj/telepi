// 系统通知（Notification API + Service Worker；需 HTTPS 或 localhost 安全上下文）
import { state } from './state.js';
import { els, toast } from './ui.js';
import { reportClientLog } from './api.js';

export function notifySupported() {
  return 'Notification' in window && window.isSecureContext;
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  if (state.swPromise) return state.swPromise;
  state.swPromise = (async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      const ready = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((resolve) => setTimeout(() => resolve(reg), 3000)),
      ]);
      const active = ready || reg;
      reportClientLog('sw_ready', {
        active: Boolean(active && active.active),
        controller: Boolean(navigator.serviceWorker.controller),
      });
      return active;
    } catch (err) {
      // 注册失败不缓存，下次（如服务端刚恢复）还可以重试
      state.swPromise = null;
      reportClientLog('sw_failed', { error: String(err && err.message ? err.message : err) });
      return null;
    }
  })();
  return state.swPromise;
}

export async function showSystemNotification(title, opts = {}) {
  if (!notifySupported()) {
    reportClientLog('notify_unsupported', { secure: window.isSecureContext });
    return false;
  }
  if (Notification.permission !== 'granted') {
    reportClientLog('notify_no_permission', { permission: Notification.permission });
    return false;
  }
  const options = { ...opts };
  const context = {
    hidden: document.hidden,
    focus: typeof document.hasFocus === 'function' ? document.hasFocus() : null,
    visibility: document.visibilityState,
    tag: options.tag || '',
  };
  const reg = await registerServiceWorker();
  if (reg && typeof reg.showNotification === 'function') {
    try {
      if (options.tag) {
        const old = await reg.getNotifications({ tag: options.tag }).catch(() => []);
        for (const n of old) n.close();
      }
      await reg.showNotification(title, options);
      reportClientLog('notify_sent', { method: 'sw', ...context });
      return true;
    } catch (err) {
      reportClientLog('notify_sw_error', { error: String(err && err.name ? `${err.name}: ${err.message}` : err) });
      console.warn('[telepi] Service Worker 通知失败', err);
    }
  }
  try {
    const n = new Notification(title, options);
    if (options.tag) state.notificationObjects.set(options.tag, n);
    n.onclick = () => {
      window.focus();
      n.close();
    };
    reportClientLog('notify_sent', { method: 'constructor', ...context });
    return true;
  } catch (err) {
    reportClientLog('notify_constructor_error', { error: String(err && err.name ? `${err.name}: ${err.message}` : err) });
    console.warn('[telepi] 系统通知失败', err);
    return false;
  }
}

export async function closeSystemNotification(tag) {
  const obj = state.notificationObjects.get(tag);
  if (obj) {
    state.notificationObjects.delete(tag);
    try {
      obj.close();
    } catch {
      /* ignore */
    }
  }
  const reg = state.swPromise ? await state.swPromise.catch(() => null) : null;
  if (reg && typeof reg.getNotifications === 'function') {
    try {
      const list = await reg.getNotifications({ tag });
      for (const n of list) n.close();
    } catch {
      /* ignore */
    }
  }
}

export function updateNotifyBtn() {
  if (!notifySupported()) {
    els.notifyBtn.classList.add('hidden');
    return;
  }
  els.notifyBtn.classList.remove('hidden');
  const p = Notification.permission;
  els.notifyBtn.textContent = p === 'granted' ? '🔔' : '🔕';
  els.notifyBtn.setAttribute('aria-label', p === 'granted' ? '系统通知已开启' : '开启系统通知');
  els.notifyBtn.title =
    p === 'granted'
      ? '系统通知已开启（点击发送测试通知）'
      : p === 'denied'
        ? '系统通知已被浏览器阻止，请在站点设置中允许'
        : '开启系统通知（工具审批请求时提醒）';
}

export async function requestNotify() {
  if (!notifySupported()) {
    toast('当前页面不是安全上下文（需 HTTPS 或 localhost），无法使用系统通知');
    return;
  }
  let p = Notification.permission;
  if (p === 'default') {
    try {
      p = await Notification.requestPermission();
    } catch {
      p = Notification.permission;
    }
  }
  updateNotifyBtn();
  if (p === 'granted') {
    toast('系统通知已开启');
    await registerServiceWorker();
    const pending = state.approvals || [];
    if (pending.length > 0) {
      notifyPendingApprovals();
    } else {
      const tag = 'telepi-test';
      const ok = await showSystemNotification('telepi', {
        body: '系统通知已开启，有工具审批请求时会在这里提醒',
        tag,
      });
      if (!ok) toast('系统通知发送失败：浏览器或系统可能屏蔽了通知');
      setTimeout(() => closeSystemNotification(tag), 4000);
    }
  } else if (p === 'denied') {
    toast('系统通知被浏览器阻止，请在地址栏站点设置中允许');
  } else {
    toast('未获得系统通知权限');
  }
}

export function pageInForeground() {
  if (document.hidden) return false;
  // 切到其他应用窗口时 document.hidden 可能仍是 false，需看窗口是否有焦点
  if (typeof document.hasFocus === 'function') return document.hasFocus();
  return true;
}

export function notifyApproval(ap) {
  if (!ap || !ap.id || state.notifiedApprovals.has(ap.id)) return;
  if (!notifySupported() || Notification.permission !== 'granted') return;
  // 页面真正在前台（可见且有焦点）时已有审批卡片，不重复发系统通知
  if (pageInForeground()) {
    reportClientLog('notify_skipped_foreground', { hidden: document.hidden });
    return;
  }
  state.notifiedApprovals.add(ap.id);
  const body = [ap.reason || '', ap.preview || ''].filter(Boolean).join('\n').slice(0, 300);
  showSystemNotification(`⚠️ 需要确认：${ap.toolName}`, {
    body,
    tag: `approval-${ap.id}`,
    requireInteraction: true,
  });
}

export function notifyPendingApprovals() {
  for (const ap of state.approvals || []) notifyApproval(ap);
}

export async function closeApprovalNote(id) {
  state.notifiedApprovals.delete(id);
  await closeSystemNotification(`approval-${id}`);
}
