// 通用 UI：DOM 引用、toast、模态框、侧栏、灯箱、主题、连接状态
import { prefs, savePrefs, state } from './state.js';

const $ = (id) => document.getElementById(id);

export const els = {
  login: $('login'),
  loginForm: $('login-form'),
  loginToken: $('login-token'),
  loginError: $('login-error'),
  app: $('app'),
  sidebar: $('sidebar'),
  overlay: $('overlay'),
  menuBtn: $('menu-btn'),
  sidebarClose: $('sidebar-close'),
  newSession: $('new-session'),
  search: $('session-search'),
  sessionList: $('session-list'),
  scheduleList: $('schedule-list'),
  connDot: $('conn-dot'),
  connText: $('conn-text'),
  connBanner: $('conn-banner'),
  sessionTitle: $('session-title'),
  sessionMeta: $('session-meta'),
  dayCost: $('day-cost'),
  usageChip: $('usage-chip'),
  themeBtn: $('theme-btn'),
  enterSend: $('enter-send'),
  notifyBtn: $('notify-btn'),
  runningPill: $('running-pill'),
  stopBtn: $('stop-btn'),
  chat: $('chat'),
  scrollBottom: $('scroll-bottom'),
  scrollBottomCount: $('scroll-bottom-count'),
  approvals: $('approvals'),
  cmdMenu: $('cmd-menu'),
  imagePreview: $('image-preview'),
  fileInput: $('file-input'),
  promptInput: $('prompt-input'),
  sendBtn: $('send-btn'),
  toast: $('toast'),
  confirmModal: $('confirm-modal'),
  confirmTitle: $('confirm-title'),
  confirmMessage: $('confirm-message'),
  confirmNote: $('confirm-note'),
  confirmOk: $('confirm-ok'),
  confirmCancel: $('confirm-cancel'),
  confirmIcon: $('confirm-icon'),
  confirmIconDanger: $('confirm-icon-danger'),
  confirmIconEdit: $('confirm-icon-edit'),
  confirmInput: $('confirm-input'),
  lightbox: $('lightbox'),
  lightboxImg: $('lightbox-img'),
  lightboxClose: $('lightbox-close'),
};

export function toast(text, ms = 2600) {
  els.toast.textContent = text;
  els.toast.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

// ---------------------------------------------------------------------------
// 模态框（焦点陷阱 + 关闭后恢复焦点）
// ---------------------------------------------------------------------------
function modalFocusables() {
  return [...els.confirmModal.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])')].filter(
    (el) => !el.classList.contains('hidden') && !el.disabled
  );
}

export function showModal(options = {}) {
  const {
    title = '请确认',
    message = '',
    note = '',
    confirmText = '确定',
    cancelText = '取消',
    tone = 'danger',
    input = null,
  } = options;
  return new Promise((resolve) => {
    const isPrompt = input !== null;
    state.modalKind = isPrompt ? 'prompt' : 'confirm';
    state.modalPrevFocus = document.activeElement;
    els.confirmTitle.textContent = title;
    els.confirmMessage.textContent = message;
    els.confirmNote.textContent = note;
    els.confirmNote.classList.toggle('hidden', !note);
    els.confirmOk.textContent = confirmText;
    els.confirmCancel.textContent = cancelText;
    els.confirmOk.className = `modal-btn ${tone === 'primary' ? 'primary' : 'danger'}`;
    els.confirmIcon.classList.toggle('accent', tone === 'primary');
    els.confirmIconDanger.classList.toggle('hidden', tone === 'primary');
    els.confirmIconEdit.classList.toggle('hidden', tone !== 'primary');
    els.confirmInput.classList.toggle('hidden', !isPrompt);
    if (isPrompt) {
      els.confirmInput.value = input.value || '';
      els.confirmInput.placeholder = input.placeholder || '';
    }
    state.modalResolve = resolve;
    els.confirmModal.classList.remove('hidden');
    if (isPrompt) {
      els.confirmInput.focus();
      els.confirmInput.select();
    } else {
      els.confirmCancel.focus();
    }
  });
}

export function confirmDialog(opts = {}) {
  return showModal(opts);
}

export function promptDialog(opts = {}) {
  return showModal({ ...opts, input: opts.input || { value: '', placeholder: '' } });
}

export function closeModal(ok) {
  if (els.confirmModal.classList.contains('hidden')) return;
  els.confirmModal.classList.add('hidden');
  const resolve = state.modalResolve;
  const kind = state.modalKind;
  state.modalResolve = null;
  const prevFocus = state.modalPrevFocus;
  state.modalPrevFocus = null;
  if (prevFocus && typeof prevFocus.focus === 'function') {
    try {
      prevFocus.focus();
    } catch {
      /* ignore */
    }
  }
  if (!resolve) return;
  resolve(kind === 'prompt' ? (ok ? els.confirmInput.value : null) : ok);
}

function handleModalKeydown(e) {
  if (els.confirmModal.classList.contains('hidden')) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeModal(false);
  } else if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    closeModal(true);
  } else if (e.key === 'Tab') {
    const items = modalFocusables();
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

// ---------------------------------------------------------------------------
// 侧栏（移动端抽屉 / 桌面端常驻可折叠）
// ---------------------------------------------------------------------------
export function isDesktop() {
  return typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches;
}

export function applySidebarState() {
  if (isDesktop()) {
    els.sidebar.classList.remove('open');
    els.overlay.classList.remove('open');
    els.app.classList.toggle('sidebar-collapsed', prefs.sidebarCollapsed);
  } else {
    els.app.classList.remove('sidebar-collapsed');
  }
}

export function isSidebarVisible() {
  if (isDesktop()) return !prefs.sidebarCollapsed;
  return els.sidebar.classList.contains('open');
}

export function openSidebar() {
  if (isDesktop()) {
    prefs.sidebarCollapsed = false;
    savePrefs();
    applySidebarState();
    return;
  }
  els.sidebar.classList.add('open');
  els.overlay.classList.add('open');
}

export function closeSidebar() {
  if (isDesktop()) {
    prefs.sidebarCollapsed = true;
    savePrefs();
    applySidebarState();
    return;
  }
  els.sidebar.classList.remove('open');
  els.overlay.classList.remove('open');
}

// ---------------------------------------------------------------------------
// 图片灯箱
// ---------------------------------------------------------------------------
export function openLightbox(src) {
  if (!src) return;
  state.lightboxPrevFocus = document.activeElement;
  els.lightboxImg.src = src;
  els.lightbox.classList.remove('hidden');
  els.lightboxClose.focus();
}

export function closeLightbox() {
  if (els.lightbox.classList.contains('hidden')) return;
  els.lightbox.classList.add('hidden');
  els.lightboxImg.removeAttribute('src');
  const prev = state.lightboxPrevFocus;
  state.lightboxPrevFocus = null;
  if (prev && typeof prev.focus === 'function') {
    try {
      prev.focus();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// 连接状态（侧栏圆点 + 顶部横幅）
// ---------------------------------------------------------------------------
export function setConnectionStatus(online) {
  els.connDot.classList.toggle('on', online);
  els.connDot.classList.toggle('off', !online);
  els.connText.textContent = online ? '在线' : '重连中…';
  els.connBanner.classList.toggle('hidden', online);
}

/** 初次连接中：不显示断线横幅，避免刷新页面时红色提示闪一下 */
export function setConnectingStatus() {
  els.connDot.classList.remove('on', 'off');
  els.connText.textContent = '连接中…';
  els.connBanner.classList.add('hidden');
}

// ---------------------------------------------------------------------------
// 主题（system / light / dark）与发送快捷键设置
// ---------------------------------------------------------------------------
function currentThemeIsDark() {
  if (prefs.theme === 'dark') return true;
  if (prefs.theme === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function applyTheme() {
  const root = document.documentElement;
  root.classList.toggle('theme-dark', prefs.theme === 'dark');
  root.classList.toggle('theme-light', prefs.theme === 'light');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', currentThemeIsDark() ? '#151715' : '#f5f4f0');
  if (els.themeBtn) {
    const label = { system: '🖥️ 跟随系统', light: '☀️ 浅色', dark: '🌙 深色' }[prefs.theme] || '主题';
    els.themeBtn.title = `主题：${label}（点击切换）`;
    els.themeBtn.setAttribute('aria-label', `主题：${label}`);
  }
}

export function cycleTheme() {
  const order = ['system', 'light', 'dark'];
  prefs.theme = order[(order.indexOf(prefs.theme) + 1) % order.length];
  savePrefs();
  applyTheme();
  const label = { system: '跟随系统', light: '浅色', dark: '深色' }[prefs.theme];
  toast(`主题：${label}`);
}

export function syncEnterSendToggle() {
  if (els.enterSend) els.enterSend.checked = prefs.enterToSend;
}

export function initUi() {
  els.menuBtn?.addEventListener('click', () => {
    if (isDesktop()) {
      if (prefs.sidebarCollapsed) openSidebar();
      else closeSidebar();
    } else if (els.sidebar.classList.contains('open')) {
      closeSidebar();
    } else {
      openSidebar();
    }
  });
  els.sidebarClose?.addEventListener('click', closeSidebar);
  els.overlay?.addEventListener('click', closeSidebar);
  els.confirmCancel?.addEventListener('click', () => closeModal(false));
  els.confirmOk?.addEventListener('click', () => closeModal(true));
  els.confirmModal?.addEventListener('click', (e) => {
    if (e.target === els.confirmModal) closeModal(false);
  });
  document.addEventListener('keydown', (e) => {
    if (!els.lightbox.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeLightbox();
      }
      return;
    }
    if (!els.confirmModal.classList.contains('hidden')) {
      handleModalKeydown(e);
      return;
    }
    if (e.key === 'Escape' && !isDesktop() && els.sidebar.classList.contains('open')) {
      closeSidebar();
    }
  });
  els.lightbox?.addEventListener('click', (e) => {
    if (e.target === els.lightbox || e.target === els.lightboxClose) closeLightbox();
  });
  els.themeBtn?.addEventListener('click', cycleTheme);
  els.enterSend?.addEventListener('change', () => {
    prefs.enterToSend = els.enterSend.checked;
    savePrefs();
    toast(prefs.enterToSend ? 'Enter 发送，Shift+Enter 换行' : 'Shift+Enter 发送，Enter 换行');
  });
  window.matchMedia('(min-width: 1024px)').addEventListener('change', applySidebarState);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (prefs.theme === 'system') applyTheme();
  });
  applySidebarState();
  applyTheme();
  syncEnterSendToggle();
}
