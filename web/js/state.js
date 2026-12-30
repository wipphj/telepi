// 全局状态与用户偏好（localStorage）

export const APP_VERSION = '20261231-1';

const PREFS_KEY = 'telepi_prefs';

const DEFAULT_PREFS = {
  theme: 'system', // system | light | dark
  enterToSend: false, // false = Shift+Enter 发送（原有行为）
  sidebarCollapsed: false,
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PREFS };
    return {
      theme: ['system', 'light', 'dark'].includes(parsed.theme) ? parsed.theme : 'system',
      enterToSend: Boolean(parsed.enterToSend),
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export const prefs = loadPrefs();

export function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore quota / privacy mode */
  }
}

export const state = {
  token: '',
  sessions: [],
  schedules: [],
  messages: [],
  activeFile: null,
  running: false,
  dayCost: null,
  sessionCost: null,
  sessionUsage: null,
  model: null,
  approvals: [],
  notifiedApprovals: new Set(), // 已弹过系统通知的 approvalId
  notificationObjects: new Map(), // tag -> Notification（不支持 SW 时的回退）
  swPromise: null,
  live: new Map(), // turnId -> 流式消息状态
  pendingImages: [], // [{data,mimeType,name}]
  optimistic: [], // 已发送但服务器 user_message 事件尚未到达的气泡
  es: null,
  sseOnline: false,
  sseOpenedOnce: false,
  search: '',
  archivedOpen: false,
  toastTimer: null,
  modalResolve: null,
  modalKind: 'confirm',
  modalPrevFocus: null,
  cmdItems: [],
  cmdIndex: 0,
  cmdOpen: false,
  seenCommandIds: new Set(),
  renderedHistory: null, // { file, items: [{ sig, el }] } 历史消息增量渲染基线
  historyStart: 0, // 已加载历史在完整消息列表中的起始下标
  historyTotal: 0,
  historyFile: null,
  lastUserText: '', // 最近一条用户消息文本（用于错误重试）
};
