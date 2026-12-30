// 聊天区滚动管理：贴底跟随、未读提示、「回到底部」按钮、历史前插保持位置
import { els } from './ui.js';

const BOTTOM_THRESHOLD = 48;
let pinned = true;
let unread = 0;
let scrollRaf = 0;
let ignoreScrollUntil = 0;

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function distanceFromBottom() {
  return els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight;
}

export function isPinned() {
  return pinned;
}

function updateButton() {
  const show = !pinned || unread > 0;
  els.scrollBottom.classList.toggle('hidden', !show);
  if (show) {
    els.scrollBottomCount.textContent = unread > 0 ? `${unread} 条新消息 ↓` : '回到底部 ↓';
  }
}

/** 贴底时才自动跟随；用户上翻查看历史时不打扰 */
export function scrollToBottom(force = false) {
  if (!force && !pinned) return;
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    els.chat.scrollTop = els.chat.scrollHeight;
  });
}

/** 有新内容（流式文本/用户消息/工具调用）时调用 */
export function notifyNewContent() {
  if (pinned) {
    scrollToBottom();
    return;
  }
  unread += 1;
  updateButton();
}

export function resetScrollState() {
  pinned = true;
  unread = 0;
  updateButton();
  scrollToBottom(true);
}

/** 显式跳到底部（按钮/发送消息后），平滑滚动并临时忽略中途 scroll 事件 */
export function jumpToBottom() {
  pinned = true;
  unread = 0;
  updateButton();
  ignoreScrollUntil = Date.now() + 700;
  const top = els.chat.scrollHeight;
  if (prefersReducedMotion()) {
    els.chat.scrollTop = top;
  } else {
    els.chat.scrollTo({ top, behavior: 'smooth' });
  }
}

/** 在 DOM 前插内容时保持当前视口位置 */
export function preserveScrollPosition(mutate) {
  const beforeTop = els.chat.scrollTop;
  const beforeHeight = els.chat.scrollHeight;
  mutate();
  const delta = els.chat.scrollHeight - beforeHeight;
  if (delta !== 0) els.chat.scrollTop = beforeTop + delta;
}

export function initScroll() {
  els.chat.addEventListener(
    'scroll',
    () => {
      if (Date.now() < ignoreScrollUntil) return;
      const near = distanceFromBottom() <= BOTTOM_THRESHOLD;
      if (near) {
        pinned = true;
        if (unread > 0) unread = 0;
      } else {
        pinned = false;
      }
      updateButton();
    },
    { passive: true }
  );
  els.scrollBottom.addEventListener('click', jumpToBottom);
  updateButton();
}
