// 流式回复实时渲染（delta 按帧合批、工具调用实时更新、turn 结束落 DOM）
import { state } from './state.js';
import { els } from './ui.js';
import { escapeHtml, formatTime } from './util.js';
import { renderMarkdown } from './markdown.js';
import {
  createMessageRow,
  createToolCallElement,
  createCostFooterElement,
  enhanceMarkdown,
  removeEmptyState,
  appendAssistantMessage,
} from './messages.js';
import { notifyNewContent } from './scroll.js';

let rafId = 0;
const dirty = new Set();

function scheduleFlush() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    for (const live of dirty) {
      if (live.thinkingDirty) {
        live.thinkingDirty = false;
        live.thinkingBody.textContent = live.thinking;
      }
      if (live.textDirty) {
        live.textDirty = false;
        live.textNode.nodeValue = live.text;
      }
    }
    dirty.clear();
    notifyNewContent();
  });
}

export function ensureLive(turnId, timestamp) {
  let live = state.live.get(turnId);
  if (live) return live;
  removeEmptyState();
  const { row, bubble, time, actions } = createMessageRow('assistant', {
    timestamp: timestamp || Date.now(),
  });
  const thinkingDetails = document.createElement('details');
  thinkingDetails.className = 'thinking-details hidden';
  const thinkingSummary = document.createElement('summary');
  thinkingSummary.textContent = '思考过程';
  const thinkingBody = document.createElement('div');
  thinkingBody.className = 'thinking-body';
  thinkingDetails.appendChild(thinkingSummary);
  thinkingDetails.appendChild(thinkingBody);

  const toolsDetails = document.createElement('details');
  toolsDetails.className = 'thinking-details tool-details hidden';
  const toolsSummary = document.createElement('summary');
  toolsSummary.textContent = '🔧 工具调用（0）';
  const toolsList = document.createElement('div');
  toolsList.className = 'tool-calls';
  toolsDetails.appendChild(toolsSummary);
  toolsDetails.appendChild(toolsList);

  const textEl = document.createElement('div');
  textEl.className = 'md md-stream';
  const textNode = document.createTextNode('');
  const cursor = document.createElement('span');
  cursor.className = 'stream-cursor';
  cursor.textContent = '▌';
  textEl.appendChild(textNode);
  textEl.appendChild(cursor);

  bubble.appendChild(thinkingDetails);
  bubble.appendChild(toolsDetails);
  bubble.appendChild(textEl);
  actions.classList.add('hidden');
  els.chat.appendChild(row);

  live = {
    row,
    bubble,
    time,
    actions,
    thinkingDetails,
    thinkingBody,
    toolsDetails,
    toolsSummary,
    toolsList,
    toolEls: new Map(),
    toolCalls: [],
    textEl,
    textNode,
    cursor,
    text: '',
    thinking: '',
    textDirty: false,
    thinkingDirty: false,
    timestamp: timestamp || Date.now(),
  };
  state.live.set(turnId, live);
  notifyNewContent();
  return live;
}

export function applyDelta(ev) {
  const live = ensureLive(ev.turnId);
  if (ev.kind === 'thinking') {
    live.thinking += ev.delta || '';
    live.thinkingDirty = true;
    live.thinkingDetails.classList.remove('hidden');
  } else {
    live.text += ev.delta || '';
    live.textDirty = true;
  }
  dirty.add(live);
  scheduleFlush();
}

export function toolStart(ev) {
  const live = ensureLive(ev.turnId);
  if (live.toolEls.has(ev.id)) return;
  const tc = {
    id: ev.id,
    name: ev.name || 'tool',
    summary: ev.summary || '',
    args: ev.args,
  };
  live.toolCalls.push(tc);
  const el = createToolCallElement(tc);
  live.toolEls.set(ev.id, { tc, el, startTs: ev.timestamp || Date.now() });
  live.toolsList.appendChild(el);
  live.toolsDetails.classList.remove('hidden');
  live.toolsSummary.textContent = `🔧 工具调用（${live.toolCalls.length}）`;
  notifyNewContent();
}

export function toolResult(ev) {
  const live = state.live.get(ev.turnId);
  const entry = live && live.toolEls.get(ev.id);
  if (!entry) return;
  entry.tc.result = ev.result || '';
  entry.tc.isError = Boolean(ev.isError);
  const durationMs = ev.timestamp ? Math.max(0, ev.timestamp - entry.startTs) : 0;
  const wasOpen = entry.el.tagName === 'DETAILS' && entry.el.open;
  const replacement = createToolCallElement(entry.tc, { open: wasOpen, durationMs });
  entry.el.replaceWith(replacement);
  entry.el = replacement;
  notifyNewContent();
}

function addAction(live, label, act, title) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-act';
  btn.dataset.act = act;
  btn.textContent = label;
  btn.title = title || label;
  live.actions.appendChild(btn);
}

export function finishTurn(ev) {
  const live = state.live.get(ev.turnId);
  if (!live) {
    // 没有对应流式行（例如页面刚刷新）：按普通消息追加
    removeEmptyState();
    appendAssistantMessage({
      text: ev.text,
      thinking: ev.thinking,
      aborted: ev.aborted,
      error: ev.error,
      footer: ev.footer,
      turnCost: ev.cost,
      timestamp: ev.timestamp,
    });
    return;
  }
  state.live.delete(ev.turnId);
  dirty.delete(live);
  live.textEl.classList.remove('md-stream');
  live.cursor.remove();
  if (ev.thinking) {
    live.thinkingDetails.classList.remove('hidden');
    live.thinkingBody.textContent = ev.thinking;
  } else if (live.thinking) {
    live.thinkingBody.textContent = live.thinking;
  }
  if (ev.error) {
    live.textEl.innerHTML = `<p class="msg-error">❌ ${escapeHtml(ev.error)}</p>`;
    live.row.__retryText = state.lastUserText || '';
    addAction(live, '重试', 'retry', '重新发送上一条消息');
  } else if (ev.aborted) {
    live.textEl.innerHTML = '<p>⏹ 已中断</p>';
  } else {
    live.textEl.innerHTML = renderMarkdown(ev.text || '（完成，无文本输出）');
    enhanceMarkdown(live.textEl);
  }
  if (ev.footer || ev.cost) {
    live.bubble.appendChild(createCostFooterElement(ev.footer || '', ev.cost));
  }
  live.time.textContent = formatTime(ev.timestamp || Date.now());
  live.row.__copyText = ev.text || ev.error || '';
  addAction(live, '复制', 'copy', '复制消息文本');
  live.actions.classList.remove('hidden');
  notifyNewContent();
}
