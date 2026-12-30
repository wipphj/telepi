// 消息 DOM 构建与历史消息增量渲染
import { state } from './state.js';
import { els, toast, openLightbox } from './ui.js';
import { escapeHtml, formatTime, formatTurnTokens, turnCostFooter } from './util.js';
import { renderMarkdown } from './markdown.js';
import { mergeConsecutiveAssistants, historyMessageSignature, planMessagePatch } from './patch.js';
import {
  notifyNewContent,
  scrollToBottom,
  preserveScrollPosition,
  resetScrollState,
} from './scroll.js';

let handlers = {
  onEdit: () => {},
  onRetry: () => {},
  onLoadEarlier: () => {},
};

export function setMessageHandlers(next) {
  handlers = { ...handlers, ...next };
}

export async function copyText(text) {
  const value = String(text ?? '');
  if (!value) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      toast('已复制');
      return;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    toast(ok ? '已复制' : '复制失败');
  } catch {
    toast('复制失败');
  }
}

/** 给 Markdown 渲染出的代码块加复制按钮（事件委托见 initMessageDelegation） */
export function enhanceMarkdown(root) {
  for (const code of root.querySelectorAll('pre > code')) {
    const pre = code.parentElement;
    if (!pre || pre.parentElement?.classList.contains('code-block')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'code-block';
    pre.replaceWith(wrap);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-copy';
    btn.textContent = '复制';
    btn.title = '复制代码';
    btn.setAttribute('aria-label', '复制代码');
    wrap.appendChild(btn);
    wrap.appendChild(pre);
  }
}

function createActionButton(label, act, title) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-act';
  btn.dataset.act = act;
  btn.textContent = label;
  btn.title = title || label;
  return btn;
}

export function buildImagesHtml(images) {
  if (!Array.isArray(images) || images.length === 0) return null;
  const wrap = document.createElement('div');
  wrap.className = 'msg-images';
  for (const img of images) {
    const el = document.createElement('img');
    el.src = `data:${img.mimeType || 'image/png'};base64,${img.data}`;
    el.alt = '图片';
    el.loading = 'lazy';
    el.decoding = 'async';
    wrap.appendChild(el);
  }
  return wrap;
}

export function createMessageRow(role, opts = {}) {
  const row = document.createElement('div');
  row.className = `msg-row ${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  row.appendChild(bubble);
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const time = document.createElement('div');
  time.className = 'msg-time';
  if (opts.timestamp) time.textContent = formatTime(opts.timestamp);
  meta.appendChild(time);
  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  meta.appendChild(actions);
  row.appendChild(meta);
  return { row, bubble, time, actions };
}

export function appendUserMessage(msg, options = {}) {
  const { row, bubble, time, actions } = createMessageRow('user', { timestamp: msg.timestamp });
  const textEl = document.createElement('div');
  textEl.textContent = msg.text || '';
  bubble.appendChild(textEl);
  const imagesEl = buildImagesHtml(msg.images);
  if (imagesEl) bubble.appendChild(imagesEl);
  actions.appendChild(createActionButton('复制', 'copy', '复制消息文本'));
  const editBtn = createActionButton('编辑', 'edit', '把这条消息填回输入框');
  actions.appendChild(editBtn);
  row.__copyText = msg.text || '';
  row.__editText = msg.text || '';
  els.chat.appendChild(row);
  if (msg.text) state.lastUserText = msg.text;
  if (options.scroll !== false) notifyNewContent();
  return { row, timeEl: time };
}

function isDiffTool(name) {
  return /edit|patch|diff|replace/i.test(String(name || ''));
}

function hasDiffLines(text) {
  return /^(?:\+[^+]|-[^-]|@@)/m.test(String(text || ''));
}

function appendTextBlock(container, labelText, text, asDiff) {
  const label = document.createElement('div');
  label.className = 'tool-call-label';
  label.textContent = labelText;
  const pre = document.createElement('pre');
  if (asDiff && hasDiffLines(text)) {
    pre.className = 'diff';
    for (const line of String(text).split('\n')) {
      const span = document.createElement('span');
      if (line.startsWith('+') && !line.startsWith('+++')) span.className = 'diff-add';
      else if (line.startsWith('-') && !line.startsWith('---')) span.className = 'diff-del';
      else if (line.startsWith('@@')) span.className = 'diff-hunk';
      span.textContent = `${line}\n`;
      pre.appendChild(span);
    }
  } else {
    pre.textContent = text;
  }
  container.appendChild(label);
  container.appendChild(pre);
}

/**
 * 工具调用卡片：折叠时不构建 args/result 的 DOM（首次展开才渲染），
 * 避免长历史下数百个 <pre> 占满 DOM。
 */
export function createToolCallElement(tc, options = {}) {
  const hasDetail = Boolean(tc.args || tc.result);
  const line = document.createElement(hasDetail ? 'details' : 'div');
  line.className = `tool-call${tc.isError ? ' error' : ''}`;
  const durationHtml = options.durationMs ? ` <span class="tool-time">⏱ ${options.durationMs}ms</span>` : '';
  const headHtml =
    `<b>${escapeHtml(tc.name)}</b>` +
    (tc.isError ? ' <span class="tool-err">失败</span>' : '') +
    durationHtml +
    (hasDetail
      ? ` <span class="tool-summary">${escapeHtml(tc.summary || '')}</span>`
      : ` ${escapeHtml(tc.summary || '')}`);
  if (!hasDetail) {
    line.innerHTML = headHtml;
    return line;
  }
  const sum = document.createElement('summary');
  sum.innerHTML = headHtml;
  line.appendChild(sum);
  let body = null;
  let built = false;
  const isDiff = isDiffTool(tc.name);
  const buildBody = () => {
    if (built) return;
    built = true;
    body = document.createElement('div');
    body.className = 'tool-call-body';
    if (tc.args) appendTextBlock(body, '参数', tc.args, isDiff);
    if (tc.result) appendTextBlock(body, tc.isError ? '错误输出' : '结果', tc.result, isDiff);
    line.appendChild(body);
  };
  line.addEventListener('toggle', () => {
    if (line.open) buildBody();
  });
  if (options.open) {
    line.open = true;
    buildBody();
  }
  return line;
}

export function createCostFooterElement(priceText, cost) {
  const el = document.createElement('div');
  el.className = 'cost-footer';
  const price = document.createElement('span');
  price.className = 'cost-price';
  price.textContent = priceText || '';
  el.appendChild(price);
  const tokensText = formatTurnTokens(cost);
  if (tokensText) {
    const tokens = document.createElement('span');
    tokens.className = 'cost-tokens';
    tokens.textContent = tokensText;
    el.appendChild(tokens);
  }
  return el;
}

export function appendAssistantMessage(msg, options = {}) {
  const { row, bubble, time, actions } = createMessageRow('assistant', { timestamp: msg.timestamp });
  if (msg.thinking) {
    const details = document.createElement('details');
    details.className = 'thinking-details';
    const summary = document.createElement('summary');
    summary.textContent = '思考过程';
    const body = document.createElement('div');
    body.className = 'thinking-body';
    body.textContent = msg.thinking;
    details.appendChild(summary);
    details.appendChild(body);
    bubble.appendChild(details);
  }
  if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
    const details = document.createElement('details');
    details.className = 'thinking-details tool-details';
    const summary = document.createElement('summary');
    summary.textContent = `🔧 工具调用（${msg.toolCalls.length}）`;
    const tools = document.createElement('div');
    tools.className = 'tool-calls';
    for (const tc of msg.toolCalls) {
      tools.appendChild(createToolCallElement(tc));
    }
    details.appendChild(summary);
    details.appendChild(tools);
    bubble.appendChild(details);
  }
  const content = document.createElement('div');
  content.className = 'md';
  const hasText = Boolean((msg.text || '').trim());
  if (msg.error) {
    content.innerHTML = `<p class="msg-error">❌ ${escapeHtml(msg.error)}</p>`;
    bubble.appendChild(content);
  } else if (msg.aborted) {
    content.innerHTML = '<p>⏹ 已中断</p>';
    bubble.appendChild(content);
  } else if (hasText) {
    content.innerHTML = renderMarkdown(msg.text);
    enhanceMarkdown(content);
    bubble.appendChild(content);
  } else if (!Array.isArray(msg.toolCalls) || msg.toolCalls.length === 0) {
    content.innerHTML = renderMarkdown('（完成，无文本输出）');
    bubble.appendChild(content);
  }
  if (msg.footer || msg.turnCost) {
    bubble.appendChild(createCostFooterElement(msg.footer || '', msg.turnCost));
  }
  actions.appendChild(createActionButton('复制', 'copy', '复制消息文本'));
  if (msg.error) {
    actions.appendChild(createActionButton('重试', 'retry', '重新发送上一条消息'));
    row.__retryText = options.retryText ?? state.lastUserText ?? '';
  }
  row.__copyText = msg.text || msg.error || '';
  els.chat.appendChild(row);
  if (options.scroll !== false) notifyNewContent();
  return row;
}

export function renderCommandEntry(entry) {
  if (!entry || !entry.id) return;
  if (state.seenCommandIds.has(entry.id)) return;
  if (entry.sessionFile && state.activeFile && entry.sessionFile !== state.activeFile) return;
  state.seenCommandIds.add(entry.id);
  removeEmptyState();
  appendUserMessage({ text: entry.text || '', timestamp: entry.timestamp || Date.now(), images: [] });
  appendAssistantMessage({ text: entry.output || '', timestamp: (entry.timestamp || Date.now()) + 1 });
}

export function removeEmptyState() {
  const empty = els.chat.querySelector('.empty-state');
  if (empty) empty.remove();
}

export function toRenderableHistoryMessage(msg) {
  if (msg.role === 'user') return msg;
  return {
    text: msg.text,
    thinking: msg.thinking,
    toolCalls: msg.toolCalls,
    timestamp: msg.timestamp,
    footer: msg.footer || turnCostFooter(msg.turnCost, state.dayCost),
    turnCost: msg.turnCost,
  };
}

export function appendHistoryMessage(msg, options = {}) {
  if (msg.role === 'user') {
    return appendUserMessage(msg, options).row;
  }
  return appendAssistantMessage(toRenderableHistoryMessage(msg), options);
}

function syncLoadEarlier() {
  const existing = els.chat.querySelector('.load-earlier');
  if (state.historyStart > 0) {
    const text = `加载更早消息（还有 ${state.historyStart} 条）`;
    if (existing) {
      existing.textContent = text;
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'load-earlier-wrap';
    wrap.dataset.persistent = '1';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'load-earlier';
    btn.dataset.act = 'load-earlier';
    btn.textContent = text;
    wrap.appendChild(btn);
    els.chat.prepend(wrap);
  } else if (existing) {
    existing.closest('.load-earlier-wrap')?.remove();
  }
}

function renderFull(merged, sigs, fileKey, preserveScroll) {
  const build = () => {
    els.chat.innerHTML = '';
    state.live.clear();
    state.optimistic = [];
    syncLoadEarlier();
    if (!merged.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.dataset.persistent = '1';
      empty.innerHTML = '<div class="big">💬</div><div>发送一条消息开始对话</div>';
      els.chat.appendChild(empty);
      state.renderedHistory = { file: fileKey, items: [] };
      return;
    }
    const items = [];
    for (let i = 0; i < merged.length; i++) {
      const el = appendHistoryMessage(merged[i], { scroll: false });
      items.push({ sig: sigs[i], el });
    }
    state.renderedHistory = { file: fileKey, items };
  };
  if (preserveScroll) {
    preserveScrollPosition(build);
  } else {
    build();
    resetScrollState();
  }
}

export function renderMessages(sessionFile = '', options = {}) {
  const merged = mergeConsecutiveAssistants(state.messages);
  const sigs = merged.map(historyMessageSignature);
  const baseline = state.renderedHistory;
  const fileKey = sessionFile || '';
  const preserveScroll = Boolean(options.preserveScroll);

  if (baseline && baseline.file === fileKey) {
    const plan = planMessagePatch(
      baseline.items.map((it) => it.sig),
      sigs
    );
    if (plan.mode === 'noop') {
      syncLoadEarlier();
      return;
    }
    // 流式输出/乐观气泡会动态修改 DOM；需要变更历史时沿用全量重建，避免两层 DOM 交叉。
    if (plan.mode === 'patch' && state.live.size === 0 && state.optimistic.length === 0) {
      const keptItems = baseline.items.slice(0, plan.keep);
      const keptEls = new Set(keptItems.map((it) => it.el));
      for (const child of Array.from(els.chat.children)) {
        if (keptEls.has(child)) continue;
        if (child.dataset && child.dataset.persistent) {
          // 保留「加载更早」/空态占位，但空态在有消息时需要移除
          if (child.classList.contains('empty-state') && merged.length > 0) child.remove();
          continue;
        }
        child.remove();
      }
      const nextItems = keptItems.slice();
      for (let i = plan.keep; i < merged.length; i++) {
        const el = appendHistoryMessage(merged[i], { scroll: false });
        nextItems.push({ sig: sigs[i], el });
      }
      state.renderedHistory = { file: fileKey, items: nextItems };
      syncLoadEarlier();
      if (preserveScroll) {
        // patch 多用于追加，不需要保位
      }
      notifyNewContent();
      return;
    }
  }

  renderFull(merged, sigs, fileKey, preserveScroll);
}

// 事件委托：代码复制 / 消息操作 / 加载更早 / 图片灯箱
export function initMessageDelegation() {
  els.chat.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const codeBtn = target.closest('.code-copy');
    if (codeBtn) {
      const code = codeBtn.closest('.code-block')?.querySelector('code');
      copyText(code ? code.textContent : '');
      return;
    }
    const img = target.closest('.msg-images img');
    if (img) {
      openLightbox(img.src);
      return;
    }
    const actBtn = target.closest('.msg-act');
    if (actBtn) {
      const row = actBtn.closest('.msg-row');
      if (!row) return;
      const act = actBtn.dataset.act;
      if (act === 'copy') copyText(row.__copyText ?? '');
      else if (act === 'edit') handlers.onEdit(row.__editText ?? '');
      else if (act === 'retry') handlers.onRetry(row.__retryText ?? '');
      return;
    }
    const loadBtn = target.closest('.load-earlier');
    if (loadBtn) handlers.onLoadEarlier();
  });
}
