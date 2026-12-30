(() => {
  'use strict';

  const APP_VERSION = '20261230-1';
  const $ = (id) => document.getElementById(id);
  const els = {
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
    sessionTitle: $('session-title'),
    sessionMeta: $('session-meta'),
    dayCost: $('day-cost'),
    notifyBtn: $('notify-btn'),
    runningPill: $('running-pill'),
    stopBtn: $('stop-btn'),
    chat: $('chat'),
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
  };

  const state = {
    token: '',
    sessions: [],
    schedules: [],
    messages: [],
    activeFile: null,
    running: false,
    dayCost: null,
    model: null,
    approvals: [],
    notifiedApprovals: new Set(), // 已弹过系统通知的 approvalId
    notificationObjects: new Map(), // tag -> Notification（不支持 SW 时的回退）
    swPromise: null,
    live: new Map(), // turnId -> { row, bubble, textEl, thinkingEl, thinkingBody, text, thinking }
    pendingImages: [], // [{data,mimeType,name}]
    optimistic: [], // 已发送但服务器 user_message 事件尚未到达的气泡 {text, row, timeEl}
    es: null,
    search: '',
    archivedOpen: false,
    toastTimer: null,
    modalResolve: null,
    modalKind: 'confirm',
    cmdItems: [],
    cmdIndex: 0,
    cmdOpen: false,
    seenCommandIds: new Set(),
    sseOpenedOnce: false,
    renderedHistory: null, // { file, items: [{ sig, el }] } 历史消息增量渲染基线
  };

  const COMMANDS = [
    { cmd: '/new', desc: '开启全新会话（旧会话存档）' },
    { cmd: '/compress', desc: '手动压缩上下文' },
    { cmd: '/model', desc: '查看/切换模型（如 /model amd）', needsArg: true },
    { cmd: '/status', desc: '查看会话状态与系统负载' },
    { cmd: '/schedule', desc: '查看/管理定时提醒（list/cancel/enable/disable）', needsArg: true },
    { cmd: '/session', desc: '显示当前会话文件与 ID' },
    { cmd: '/stop', desc: '中断当前任务' },
  ];

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCny(n) {
    const v = Number(n) || 0;
    return `¥${v >= 100 ? v.toFixed(2) : v.toFixed(4)}`;
  }

  function sessionLabel(session) {
    if (!session) return '';
    return session.name || session.summary || '(空会话)';
  }

  function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatFullTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function toast(text, ms = 2600) {
    els.toast.textContent = text;
    els.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
  }

  function showModal({
    title = '请确认', message = '', note = '', confirmText = '确定', cancelText = '取消',
    tone = 'danger', input = null,
  } = {}) {
    return new Promise((resolve) => {
      const isPrompt = input !== null;
      state.modalKind = isPrompt ? 'prompt' : 'confirm';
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

  function confirmDialog(opts = {}) {
    return showModal(opts);
  }

  function promptDialog(opts = {}) {
    return showModal({ ...opts, input: opts.input || { value: '', placeholder: '' } });
  }

  function closeModal(ok) {
    if (els.confirmModal.classList.contains('hidden')) return;
    els.confirmModal.classList.add('hidden');
    const resolve = state.modalResolve;
    const kind = state.modalKind;
    state.modalResolve = null;
    if (!resolve) return;
    resolve(kind === 'prompt' ? (ok ? els.confirmInput.value : null) : ok);
  }

  function openSidebar() {
    els.sidebar.classList.add('open');
    els.overlay.classList.add('open');
    refreshSessions();
    refreshSchedules();
  }
  function closeSidebar() {
    els.sidebar.classList.remove('open');
    els.overlay.classList.remove('open');
  }

  // ---------------------------------------------------------------------------
  // Markdown 轻量渲染（无外部依赖；先转义再格式化，链接仅允许 http/https）
  // ---------------------------------------------------------------------------
  function renderInline(text) {
    let out = escapeHtml(text);
    // 行内代码先占位，避免内部再解析
    const codeSpans = [];
    out = out.replace(/`([^`\n]+)`/g, (_m, code) => {
      codeSpans.push(code);
      return `\u0000CODE${codeSpans.length - 1}\u0000`;
    });
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => `<code>${codeSpans[Number(i)] ?? ''}</code>`);
    return out;
  }

  function renderMarkdown(src) {
    const text = String(src ?? '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const html = [];
    let inCode = false;
    let codeLines = [];
    let para = [];
    const listStack = []; // [{ indent, type, openLi }] 支持嵌套与松散列表
    let quoteLines = [];

    const flushPara = () => {
      if (para.length) {
        html.push(`<p>${para.map(renderInline).join('<br>')}</p>`);
        para = [];
      }
    };
    const closeListItem = () => {
      const top = listStack[listStack.length - 1];
      if (top && top.openLi) {
        html.push('</li>');
        top.openLi = false;
      }
    };
    const closeListLevel = () => {
      const top = listStack.pop();
      if (!top) return;
      if (top.openLi) html.push('</li>');
      html.push(top.type === 'ol' ? '</ol>' : '</ul>');
    };
    const flushList = () => {
      while (listStack.length) closeListLevel();
    };
    const isListLine = (line) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
    const openList = (type, indent, startNum) => {
      const attr = type === 'ol' && startNum !== 1 ? ` start="${startNum}"` : '';
      html.push(`<${type}${attr}>`);
      listStack.push({ indent, type, openLi: false });
    };
    const flushQuote = () => {
      if (quoteLines.length) {
        html.push(`<blockquote>${quoteLines.map(renderInline).join('<br>')}</blockquote>`);
        quoteLines = [];
      }
    };
    const flushAll = () => {
      flushPara();
      flushList();
      flushQuote();
    };

    const splitTableRow = (line) => {
      let t = line.trim();
      if (t.startsWith('|')) t = t.slice(1);
      if (t.endsWith('|')) t = t.slice(0, -1);
      return t.split('|').map((cell) => cell.trim());
    };
    const parseTableAlign = (line) => {
      if (!line.includes('-')) return null;
      const cells = splitTableRow(line);
      if (cells.length === 0) return null;
      const aligns = [];
      for (const raw of cells) {
        const c = raw.replace(/\s+/g, '');
        if (!/^:?-{3,}:?$/.test(c)) return null;
        if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
        else if (c.endsWith(':')) aligns.push('right');
        else aligns.push('left');
      }
      return aligns;
    };
    const renderTable = (headers, aligns, rows) => {
      const cls = (idx) => (aligns[idx] === 'center' ? ' class="align-center"' : aligns[idx] === 'right' ? ' class="align-right"' : '');
      const head = headers.map((h, idx) => `<th${cls(idx)}>${renderInline(h)}</th>`).join('');
      const body = rows
        .map((row) => {
          const cells = headers
            .map((_, idx) => `<td${cls(idx)}>${renderInline(row[idx] ?? '')}</td>`)
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('');
      return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
    };

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (/^\s*```/.test(line)) {
        if (!inCode) {
          flushAll();
          inCode = true;
          codeLines = [];
        } else {
          html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
          inCode = false;
          codeLines = [];
        }
        continue;
      }
      if (inCode) {
        codeLines.push(line);
        continue;
      }
      if (/^\s*$/.test(line)) {
        // 松散列表（项之间有空行）仍属于同一个列表；否则每段都会从 1 重新编号
        if (listStack.length) {
          let k = li + 1;
          while (k < lines.length && /^\s*$/.test(lines[k])) k++;
          if (k < lines.length && isListLine(lines[k])) continue;
        }
        flushAll();
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) {
        flushAll();
        const level = heading[1].length;
        html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
        continue;
      }
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        flushAll();
        html.push('<hr>');
        continue;
      }
      // GFM 表格：当前行含 | 且下一行是 |---|:---:| 分隔行
      if (line.includes('|') && li + 1 < lines.length) {
        const aligns = parseTableAlign(lines[li + 1]);
        const headers = aligns ? splitTableRow(line) : [];
        if (aligns && headers.length === aligns.length) {
          flushAll();
          const rows = [];
          let j = li + 2;
          while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
            rows.push(splitTableRow(lines[j]));
            j++;
          }
          html.push(renderTable(headers, aligns, rows));
          li = j - 1;
          continue;
        }
      }
      const quote = /^\s*>\s?(.*)$/.exec(line);
      if (quote) {
        flushPara();
        flushList();
        quoteLines.push(quote[1]);
        continue;
      }
      const ul = /^(\s*)[-*+]\s+(.*)$/.exec(line);
      const ol = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
      if (ul || ol) {
        flushPara();
        flushQuote();
        const type = ul ? 'ul' : 'ol';
        const content = ul ? ul[2] : ol[3];
        const startNum = ol ? Number(ol[2]) : 1;
        const indent = (ul ? ul[1] : ol[1]).replace(/\t/g, '    ').length;
        while (listStack.length && indent < listStack[listStack.length - 1].indent) {
          closeListLevel();
        }
        const top = listStack[listStack.length - 1];
        if (!top || indent > top.indent) {
          openList(type, indent, startNum);
        } else if (top.type !== type) {
          closeListLevel();
          openList(type, indent, startNum);
        } else {
          closeListItem();
        }
        html.push(`<li>${renderInline(content)}`);
        listStack[listStack.length - 1].openLi = true;
        continue;
      }
      flushList();
      flushQuote();
      para.push(line);
    }
    if (inCode) html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
    flushAll();
    return html.join('');
  }

  // ---------------------------------------------------------------------------
  // API / 登录
  // ---------------------------------------------------------------------------
  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  async function api(path, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    headers.Authorization = `Bearer ${state.token}`;
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, Object.assign({}, options, { headers }));
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.status === 401) {
      logout('登录已失效，请重新输入 token');
      throw new ApiError('未授权', 401);
    }
    if (!res.ok || (data && data.ok === false)) {
      throw new ApiError((data && data.error) || `请求失败（HTTP ${res.status}）`, res.status);
    }
    return data;
  }

  function logout(message) {
    state.token = '';
    localStorage.removeItem('telepi_token');
    if (state.es) {
      state.es.close();
      state.es = null;
    }
    els.app.classList.add('hidden');
    els.login.classList.remove('hidden');
    els.loginError.textContent = message || '';
    els.loginToken.value = '';
    els.loginToken.focus();
  }

  async function login(token) {
    state.token = token.trim();
    if (!state.token) return;
    els.loginError.textContent = '';
    try {
      await api('/api/state');
      localStorage.setItem('telepi_token', state.token);
      els.login.classList.add('hidden');
      els.app.classList.remove('hidden');
      await bootstrap();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        els.loginError.textContent = 'token 不正确';
      } else {
        els.loginError.textContent = err.message || '连接失败';
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 状态 & 数据加载
  // ---------------------------------------------------------------------------
  function applyState(s) {
    if (!s) return;
    state.running = Boolean(s.running);
    state.activeFile = s.activeFile || null;
    state.dayCost = s.dayCost || null;
    state.model = s.session && s.session.model ? s.session.model : null;
    if (Array.isArray(s.approvals)) {
      state.approvals = s.approvals;
    }
    if (Array.isArray(s.schedules)) {
      state.schedules = s.schedules;
    }
    if (state.activeFile) {
      const current = state.sessions.find((x) => x.file === state.activeFile);
      els.sessionTitle.textContent = current
        ? sessionLabel(current)
        : (state.activeFile.split('/').pop() || '当前会话');
    }
    const metaParts = [];
    if (state.model) metaParts.push(`${state.model.provider}/${state.model.id}`);
    if (s.session && typeof s.session.messageCount === 'number') metaParts.push(`${s.session.messageCount} 条消息`);
    if (state.activeFile) metaParts.push(state.activeFile.split('/').pop());
    els.sessionMeta.textContent = metaParts.join(' · ');
    els.dayCost.textContent = `今日 ${formatCny(state.dayCost ? state.dayCost.cny : 0)}`;
    els.runningPill.classList.toggle('hidden', !state.running);
    els.stopBtn.classList.toggle('hidden', !state.running);
    renderApprovals();
  }

  async function refreshState() {
    const s = await api('/api/state');
    applyState(s);
    return s;
  }

  async function refreshSessions() {
    const data = await api('/api/sessions');
    state.sessions = data.sessions || [];
    state.activeFile = data.activeFile || state.activeFile;
    renderSessions();
    if (state.activeFile) {
      const cur = state.sessions.find((x) => x.file === state.activeFile);
      if (cur) els.sessionTitle.textContent = sessionLabel(cur);
    }
  }

  async function refreshSchedules() {
    const data = await api('/api/schedules');
    state.schedules = data.jobs || [];
    renderSchedules();
  }

  async function loadMessages(file) {
    const query = file ? `?file=${encodeURIComponent(file.split('/').pop())}` : '';
    const data = await api(`/api/messages${query}`);
    if (data.dayCost) state.dayCost = data.dayCost;
    els.dayCost.textContent = `今日 ${formatCny(state.dayCost ? state.dayCost.cny : 0)}`;
    if (file && file !== state.activeFile) {
      // 查看历史只读；当前实现切会话才设置 active，这里不会发生
    } else {
      state.messages = data.messages || [];
      renderMessages(data.file || '');
    }
  }

  async function refreshAll() {
    const s = await refreshState();
    await Promise.all([refreshSessions(), refreshSchedules()]);
    applyState(s);
    await loadMessages(null);
  }

  // visibilitychange 与 SSE 重连可能几乎同时发生：短时间内只发一次补刷新。
  const RESUME_REFRESH_DEDUPE_MS = 5000;
  let lastResumeRefreshAt = 0;
  let resumeRefreshPromise = null;
  function requestResumeRefresh() {
    if (resumeRefreshPromise) return resumeRefreshPromise;
    const now = Date.now();
    if (now - lastResumeRefreshAt < RESUME_REFRESH_DEDUPE_MS) return Promise.resolve();
    lastResumeRefreshAt = now;
    resumeRefreshPromise = refreshAll()
      .catch((err) => {
        lastResumeRefreshAt = 0;
        throw err;
      })
      .finally(() => {
        resumeRefreshPromise = null;
      });
    return resumeRefreshPromise;
  }

  // ---------------------------------------------------------------------------
  // 渲染：会话 / 定时提醒 / 审批 / 消息
  // ---------------------------------------------------------------------------
  function sessionMatches(s, q) {
    if (!q) return true;
    return (
      (s.name || '').toLowerCase().includes(q) ||
      (s.summary || '').toLowerCase().includes(q) ||
      (s.id || '').toLowerCase().includes(q) ||
      (s.fileName || '').toLowerCase().includes(q)
    );
  }

  function createSessionItem(s) {
    const item = document.createElement('div');
    item.className = `session-item${s.active ? ' active' : ''}${s.archived ? ' archived' : ''}`;
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'session-open';
    const summary = document.createElement('div');
    summary.className = 's-summary';
    summary.textContent = sessionLabel(s);
    const meta = document.createElement('div');
    meta.className = 's-meta';
    const time = document.createElement('span');
    time.textContent = formatTime(s.updatedAt);
    const count = document.createElement('span');
    count.textContent = `${s.messageCount} 条`;
    meta.appendChild(time);
    meta.appendChild(count);
    if (s.active) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '当前';
      meta.appendChild(badge);
    }
    if (s.archived) {
      const badge = document.createElement('span');
      badge.className = 'badge archived-badge';
      badge.textContent = '已归档';
      meta.appendChild(badge);
    }
    open.appendChild(summary);
    open.appendChild(meta);
    open.title = `${s.name ? `${s.name}\n${s.summary || ''}` : (s.summary || '')}\n${s.fileName || ''}`;
    open.addEventListener('click', () => switchSession(s));

    const actions = document.createElement('div');
    actions.className = 'session-actions';
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'session-act';
    rename.textContent = '✎';
    rename.title = '重命名会话';
    rename.addEventListener('click', () => renameSession(s));
    const archive = document.createElement('button');
    archive.type = 'button';
    archive.className = 'session-act';
    archive.textContent = s.archived ? '↩' : '📦';
    archive.title = s.archived ? '取消归档' : '归档会话（保留内容，仅折叠）';
    archive.addEventListener('click', () => archiveSession(s, !s.archived));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'session-act danger';
    del.textContent = '🗑';
    del.title = '删除会话';
    del.addEventListener('click', () => deleteSession(s));
    actions.appendChild(rename);
    actions.appendChild(archive);
    actions.appendChild(del);

    item.appendChild(open);
    item.appendChild(actions);
    return item;
  }

  function renderSessions() {
    const q = state.search.trim().toLowerCase();
    const list = state.sessions.filter((s) => sessionMatches(s, q));
    const normal = list.filter((s) => !s.archived);
    const archived = list.filter((s) => s.archived);
    els.sessionList.innerHTML = '';
    if (list.length === 0) {
      const div = document.createElement('div');
      div.className = 'empty-hint';
      div.style.cssText = 'padding:12px 6px;color:var(--ink-3);font-size:13px';
      div.textContent = q ? '没有匹配的会话' : '暂无历史会话';
      els.sessionList.appendChild(div);
      return;
    }
    for (const s of normal) {
      els.sessionList.appendChild(createSessionItem(s));
    }
    if (archived.length > 0) {
      const group = document.createElement('details');
      group.className = 'archived-group';
      // 搜索时自动展开以便看到命中项；否则默认折叠，用户手动展开后记住状态
      group.open = q ? true : state.archivedOpen;
      group.addEventListener('toggle', () => {
        state.archivedOpen = group.open;
      });
      const summary = document.createElement('summary');
      summary.className = 'archived-summary';
      summary.textContent = `📦 已归档（${archived.length}）`;
      group.appendChild(summary);
      const body = document.createElement('div');
      body.className = 'archived-list';
      for (const s of archived) {
        body.appendChild(createSessionItem(s));
      }
      group.appendChild(body);
      els.sessionList.appendChild(group);
    }
  }

  function renderSchedules() {
    els.scheduleList.innerHTML = '';
    if (!state.schedules.length) {
      const div = document.createElement('div');
      div.style.cssText = 'padding:8px 6px;color:var(--ink-3);font-size:12px';
      div.textContent = '暂无定时提醒';
      els.scheduleList.appendChild(div);
      return;
    }
    for (const job of state.schedules) {
      const item = document.createElement('div');
      item.className = `schedule-item${job.enabled ? '' : ' disabled'}`;
      const text = document.createElement('div');
      text.className = 'sch-text';
      text.textContent = `⏰ ${job.text}`;
      const meta = document.createElement('div');
      meta.className = 'sch-meta';
      const next = job.nextRunAt ? formatFullTime(job.nextRunAt) : '已结束';
      meta.textContent = `${job.type} · ${job.schedule} · 下次 ${next}`;
      const actions = document.createElement('div');
      actions.className = 'schedule-actions';
      if (job.type !== 'once' || job.enabled) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = job.enabled ? '停用' : '启用';
        toggle.addEventListener('click', () =>
          scheduleAction(job.enabled ? 'disable' : 'enable', job.id)
        );
        actions.appendChild(toggle);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: '删除定时提醒',
          message: `确定删除定时提醒「${job.text}」吗？`,
          note: '删除后不再触发。',
          confirmText: '删除',
        });
        if (ok) scheduleAction('remove', job.id);
      });
      actions.appendChild(del);
      item.appendChild(text);
      item.appendChild(meta);
      item.appendChild(actions);
      els.scheduleList.appendChild(item);
    }
  }

  async function scheduleAction(action, id) {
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

  // ---------------------------------------------------------------------------
  // 系统通知（浏览器 Notification API + Service Worker；需 HTTPS 或 localhost 安全上下文）
  // Android Chrome / iOS PWA 不支持 new Notification()，必须走 Service Worker。
  // ---------------------------------------------------------------------------
  function reportClientLog(event, detail) {
    try {
      if (!state.token) return;
      fetch('/api/client-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telepi-Token': state.token },
        body: JSON.stringify({ event, detail: { ...detail, version: APP_VERSION } }),
        keepalive: true,
      }).catch(() => {});
    } catch {}
  }

  function notifySupported() {
    return 'Notification' in window && window.isSecureContext;
  }

  function registerServiceWorker() {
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

  async function showSystemNotification(title, opts = {}) {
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

  async function closeSystemNotification(tag) {
    const obj = state.notificationObjects.get(tag);
    if (obj) {
      state.notificationObjects.delete(tag);
      try { obj.close(); } catch {}
    }
    const reg = state.swPromise ? await state.swPromise.catch(() => null) : null;
    if (reg && typeof reg.getNotifications === 'function') {
      try {
        const list = await reg.getNotifications({ tag });
        for (const n of list) n.close();
      } catch {}
    }
  }

  function updateNotifyBtn() {
    if (!notifySupported()) {
      els.notifyBtn.classList.add('hidden');
      return;
    }
    els.notifyBtn.classList.remove('hidden');
    const p = Notification.permission;
    els.notifyBtn.textContent = p === 'granted' ? '🔔' : '🔕';
    els.notifyBtn.title = p === 'granted'
      ? '系统通知已开启（点击发送测试通知）'
      : p === 'denied'
        ? '系统通知已被浏览器阻止，请在站点设置中允许'
        : '开启系统通知（工具审批请求时提醒）';
  }

  async function requestNotify() {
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
      if (state.approvals.length > 0) {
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

  function pageInForeground() {
    if (document.hidden) return false;
    // 切到其他应用窗口时 document.hidden 可能仍是 false，需看窗口是否有焦点
    if (typeof document.hasFocus === 'function') return document.hasFocus();
    return true;
  }

  function notifyApproval(ap) {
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

  function notifyPendingApprovals() {
    for (const ap of state.approvals) notifyApproval(ap);
  }

  async function closeApprovalNote(id) {
    state.notifiedApprovals.delete(id);
    await closeSystemNotification(`approval-${id}`);
  }

  function renderApprovals() {
    document.title = state.approvals.length > 0
      ? `(${state.approvals.length}) ⚠️ 需要确认 - telepi`
      : 'telepi';
    els.approvals.innerHTML = '';
    for (const ap of state.approvals) {
      const card = document.createElement('div');
      card.className = 'approval-card';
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

  async function resolveApproval(id, approve) {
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

  function buildImagesHtml(images) {
    if (!Array.isArray(images) || images.length === 0) return null;
    const wrap = document.createElement('div');
    wrap.className = 'msg-images';
    for (const img of images) {
      const el = document.createElement('img');
      el.src = `data:${img.mimeType || 'image/png'};base64,${img.data}`;
      el.alt = '图片';
      el.addEventListener('click', () => window.open(el.src, '_blank', 'noopener'));
      wrap.appendChild(el);
    }
    return wrap;
  }

  function createMessageRow(role, opts = {}) {
    const row = document.createElement('div');
    row.className = `msg-row ${role}`;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    row.appendChild(bubble);
    const time = document.createElement('div');
    time.className = 'msg-time';
    if (opts.timestamp) time.textContent = formatTime(opts.timestamp);
    row.appendChild(time);
    return { row, bubble, time };
  }

  function appendUserMessage(msg, options = {}) {
    const { row, bubble, time } = createMessageRow('user', { timestamp: msg.timestamp });
    const textEl = document.createElement('div');
    textEl.textContent = msg.text || '';
    bubble.appendChild(textEl);
    const imagesEl = buildImagesHtml(msg.images);
    if (imagesEl) bubble.appendChild(imagesEl);
    els.chat.appendChild(row);
    if (options.scroll !== false) scrollToBottom();
    return { row, timeEl: time };
  }

  function createToolCallElement(tc) {
    const hasDetail = Boolean(tc.args || tc.result);
    const line = document.createElement(hasDetail ? 'details' : 'div');
    line.className = 'tool-call' + (tc.isError ? ' error' : '');
    const headHtml = `<b>${escapeHtml(tc.name)}</b>` +
      (tc.isError ? ' <span class="tool-err">失败</span>' : '') +
      (hasDetail ? ' <span class="tool-summary">' + escapeHtml(tc.summary || '') + '</span>'
                 : ' ' + escapeHtml(tc.summary || ''));
    if (hasDetail) {
      const sum = document.createElement('summary');
      sum.innerHTML = headHtml;
      line.appendChild(sum);
      const body = document.createElement('div');
      body.className = 'tool-call-body';
      if (tc.args) {
        const label = document.createElement('div');
        label.className = 'tool-call-label';
        label.textContent = '参数';
        const pre = document.createElement('pre');
        pre.textContent = tc.args;
        body.appendChild(label);
        body.appendChild(pre);
      }
      if (tc.result) {
        const label = document.createElement('div');
        label.className = 'tool-call-label';
        label.textContent = tc.isError ? '错误输出' : '结果';
        const pre = document.createElement('pre');
        pre.textContent = tc.result;
        body.appendChild(label);
        body.appendChild(pre);
      }
      line.appendChild(body);
    } else {
      line.innerHTML = headHtml;
    }
    return line;
  }

  function appendAssistantMessage(msg, options = {}) {
    const { row, bubble, time } = createMessageRow('assistant', { timestamp: msg.timestamp });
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
      bubble.appendChild(content);
    } else if (!Array.isArray(msg.toolCalls) || msg.toolCalls.length === 0) {
      content.innerHTML = renderMarkdown('（完成，无文本输出）');
      bubble.appendChild(content);
    }
    if (msg.footer || msg.turnCost) {
      bubble.appendChild(createCostFooterElement(msg.footer || '', msg.turnCost));
    }
    els.chat.appendChild(row);
    if (options.scroll !== false) scrollToBottom();
    return row;
  }

  function renderCommandEntry(entry) {
    if (!entry || !entry.id) return;
    if (state.seenCommandIds.has(entry.id)) return;
    if (entry.sessionFile && state.activeFile && entry.sessionFile !== state.activeFile) return;
    state.seenCommandIds.add(entry.id);
    removeEmptyState();
    appendUserMessage({ text: entry.text || '', timestamp: entry.timestamp || Date.now(), images: [] });
    appendAssistantMessage({ text: entry.output || '', timestamp: (entry.timestamp || Date.now()) + 1 });
  }

  function turnCostFooter(turnCost, dayCost) {
    if (!turnCost) return '';
    const est = turnCost.estimatedCny > 0;
    const turnStr = `${est ? '≈' : ''}${formatCny(turnCost.cny)}${est ? (turnCost.exactCny > 0 ? '（含估算）' : '（估算）') : ''}`;
    const dayStr = dayCost ? `${formatCny(dayCost.cny)}${dayCost.estimatedCny > 0 ? '（含估算）' : ''}` : '';
    return dayStr ? `💰 本次 ${turnStr} · 今日 ${dayStr}` : `💰 本次 ${turnStr}`;
  }

  function fmtTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
    return String(v);
  }

  function formatTurnTokens(cost) {
    if (!cost) return '';
    const input = Number(cost.input) || 0;
    const output = Number(cost.output) || 0;
    const cacheRead = Number(cost.cacheRead) || 0;
    const totalIn = input + cacheRead;
    const hitRate = totalIn > 0 ? (cacheRead / totalIn) * 100 : 0;
    const hit = cacheRead > 0 ? `命中 ${fmtTokens(cacheRead)} (${hitRate.toFixed(1)}%)` : '命中 0';
    return `输入 ${fmtTokens(input)} · 输出 ${fmtTokens(output)} · ${hit}`;
  }

  function createCostFooterElement(priceText, cost) {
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

  function mergeConsecutiveAssistants(messages) {
    const merged = [];
    for (const msg of messages) {
      const prev = merged[merged.length - 1];
      if (msg.role === 'assistant' && prev && prev.role === 'assistant') {
        const joinText = (a, b) => {
          const left = (a || '').trim();
          const right = (b || '').trim();
          if (!left) return right;
          if (!right) return left;
          return `${left}\n\n${right}`;
        };
        prev.text = joinText(prev.text, msg.text);
        if (msg.thinking) prev.thinking = joinText(prev.thinking, msg.thinking);
        if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
          prev.toolCalls = [...(prev.toolCalls || []), ...msg.toolCalls];
        }
        prev.timestamp = msg.timestamp || prev.timestamp;
        prev.footer = msg.footer || prev.footer;
        prev.turnCost = msg.turnCost || prev.turnCost;
      } else {
        merged.push(
          Object.assign({}, msg, {
            toolCalls: Array.isArray(msg.toolCalls) ? [...msg.toolCalls] : undefined,
          })
        );
      }
    }
    return merged;
  }

  function toolCallsSignature(toolCalls) {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
    return toolCalls
      .map((tc) =>
        [
          tc.id || '',
          tc.name || '',
          tc.summary || '',
          tc.isError ? 1 : 0,
          tc.args || '',
          tc.result || '',
        ].join('\u0002')
      )
      .join('\u0003');
  }

  function imagesSignature(images) {
    if (!Array.isArray(images) || images.length === 0) return '';
    return images
      .map((img) => {
        const data = img && typeof img.data === 'string' ? img.data : '';
        const mime = (img && img.mimeType) || '';
        return `${mime}:${data.length}:${data.slice(0, 24)}:${data.slice(-24)}`;
      })
      .join('\u0002');
  }

  function historyMessageSignature(msg) {
    if (msg.role === 'user') {
      return ['user', msg.timestamp || 0, msg.text || '', imagesSignature(msg.images)].join('\u0001');
    }
    return [
      'assistant',
      msg.timestamp || 0,
      msg.text || '',
      msg.thinking || '',
      msg.footer || '',
      msg.turnCost ? JSON.stringify(msg.turnCost) : '',
      toolCallsSignature(msg.toolCalls),
    ].join('\u0001');
  }

  function toRenderableHistoryMessage(msg) {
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

  function appendHistoryMessage(msg, options = {}) {
    if (msg.role === 'user') {
      return appendUserMessage(msg, options).row;
    }
    return appendAssistantMessage(toRenderableHistoryMessage(msg), options);
  }

  // 比较已渲染历史消息与最新历史的签名，决定跳过/增量补尾部/全量重建。
  function planMessagePatch(prevSigs, nextSigs) {
    const prevLen = prevSigs.length;
    const nextLen = nextSigs.length;
    let keep = 0;
    while (keep < prevLen && keep < nextLen && prevSigs[keep] === nextSigs[keep]) keep++;
    if (keep === nextLen && prevLen === nextLen) return { mode: 'noop', keep };
    if (keep === prevLen && nextLen >= prevLen) return { mode: 'patch', keep };
    if (keep >= prevLen - 1 && nextLen > keep) return { mode: 'patch', keep };
    return { mode: 'full', keep: 0 };
  }

  function renderMessages(sessionFile = '') {
    const merged = mergeConsecutiveAssistants(state.messages);
    const sigs = merged.map(historyMessageSignature);
    const baseline = state.renderedHistory;
    const fileKey = sessionFile || '';

    if (baseline && baseline.file === fileKey) {
      const plan = planMessagePatch(
        baseline.items.map((it) => it.sig),
        sigs
      );
      if (plan.mode === 'noop') return;
      // 流式输出/乐观气泡会动态修改 DOM；需要变更历史时沿用全量重建，避免两层 DOM 交叉。
      if (plan.mode === 'patch' && state.live.size === 0 && state.optimistic.length === 0) {
        const keptItems = baseline.items.slice(0, plan.keep);
        const keptEls = new Set(keptItems.map((it) => it.el));
        for (const child of Array.from(els.chat.children)) {
          if (!keptEls.has(child)) child.remove();
        }
        const nextItems = keptItems.slice();
        for (let i = plan.keep; i < merged.length; i++) {
          const el = appendHistoryMessage(merged[i], { scroll: false });
          nextItems.push({ sig: sigs[i], el });
        }
        state.renderedHistory = { file: fileKey, items: nextItems };
        scrollToBottom();
        return;
      }
    }

    els.chat.innerHTML = '';
    state.live.clear();
    state.optimistic = [];
    if (!merged.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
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
    scrollToBottom();
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      els.chat.scrollTop = els.chat.scrollHeight;
    });
  }

  // ---------------------------------------------------------------------------
  // 实时流式消息
  // ---------------------------------------------------------------------------
  function removeEmptyState() {
    const empty = els.chat.querySelector('.empty-state');
    if (empty) empty.remove();
  }

  function ensureLive(turnId, timestamp) {
    let live = state.live.get(turnId);
    if (live) return live;
    removeEmptyState();
    const { row, bubble, time } = createMessageRow('assistant', { timestamp: timestamp || Date.now() });
    const thinkingDetails = document.createElement('details');
    thinkingDetails.className = 'thinking-details hidden';
    const summary = document.createElement('summary');
    summary.textContent = '思考过程';
    const thinkingBody = document.createElement('div');
    thinkingBody.className = 'thinking-body';
    thinkingDetails.appendChild(summary);
    thinkingDetails.appendChild(thinkingBody);
    const textEl = document.createElement('div');
    textEl.className = 'md md-stream';
    const cursor = document.createElement('span');
    cursor.textContent = ' ▌';
    textEl.appendChild(cursor);
    const toolsDetails = document.createElement('details');
    toolsDetails.className = 'thinking-details tool-details hidden';
    const toolsSummary = document.createElement('summary');
    toolsSummary.textContent = '🔧 工具调用（0）';
    const toolsList = document.createElement('div');
    toolsList.className = 'tool-calls';
    toolsDetails.appendChild(toolsSummary);
    toolsDetails.appendChild(toolsList);
    bubble.appendChild(thinkingDetails);
    bubble.appendChild(toolsDetails);
    bubble.appendChild(textEl);
    els.chat.appendChild(row);
    live = {
      row,
      bubble,
      time,
      thinkingDetails,
      thinkingBody,
      toolsDetails,
      toolsSummary,
      toolsList,
      toolEls: new Map(),
      toolCalls: [],
      textEl,
      text: '',
      thinking: '',
      timestamp: timestamp || Date.now(),
    };
    state.live.set(turnId, live);
    scrollToBottom();
    return live;
  }

  function handleEvent(ev) {
    switch (ev.type) {
      case 'state': {
        applyState(ev.state);
        break;
      }
      case 'user_message': {
        removeEmptyState();
        // 优先认领本地乐观气泡（按 FIFO 匹配相同文本），避免重复渲染两条；
        // 事件可能先于 POST /api/prompt 的响应到达，所以只依赖乐观队列，不再依赖请求时序。
        const idx = state.optimistic.findIndex((p) => p.text === ev.text);
        if (idx >= 0) {
          const [pending] = state.optimistic.splice(idx, 1);
          if (pending.timeEl && ev.timestamp) {
            pending.timeEl.textContent = formatTime(ev.timestamp);
          }
        } else {
          appendUserMessage({
            text: ev.text,
            timestamp: ev.timestamp,
            images: [],
          });
        }
        scrollToBottom();
        break;
      }
      case 'delta': {
        const live = ensureLive(ev.turnId);
        if (ev.kind === 'text') {
          live.text += ev.delta || '';
          live.textEl.textContent = live.text;
          const cursor = document.createElement('span');
          cursor.textContent = ' ▌';
          live.textEl.appendChild(cursor);
        } else if (ev.kind === 'thinking') {
          live.thinking += ev.delta || '';
          live.thinkingDetails.classList.remove('hidden');
          live.thinkingBody.textContent = live.thinking;
        }
        scrollToBottom();
        break;
      }
      case 'tool_start': {
        const live = ensureLive(ev.turnId);
        if (live.toolEls.has(ev.id)) break;
        const tc = {
          id: ev.id,
          name: ev.name || 'tool',
          summary: ev.summary || '',
          args: ev.args,
        };
        live.toolCalls.push(tc);
        const el = createToolCallElement(tc);
        live.toolEls.set(ev.id, { tc, el });
        live.toolsList.appendChild(el);
        live.toolsDetails.classList.remove('hidden');
        live.toolsSummary.textContent = `🔧 工具调用（${live.toolCalls.length}）`;
        scrollToBottom();
        break;
      }
      case 'tool_result': {
        const live = state.live.get(ev.turnId);
        const entry = live && live.toolEls.get(ev.id);
        if (!entry) break;
        entry.tc.result = ev.result || '';
        entry.tc.isError = Boolean(ev.isError);
        const wasOpen = entry.el.tagName === 'DETAILS' && entry.el.open;
        const replacement = createToolCallElement(entry.tc);
        if (wasOpen && replacement.tagName === 'DETAILS') replacement.open = true;
        entry.el.replaceWith(replacement);
        entry.el = replacement;
        scrollToBottom();
        break;
      }
      case 'turn_finished': {
        const live = state.live.get(ev.turnId);
        if (live) {
          state.live.delete(ev.turnId);
          live.textEl.textContent = '';
          live.textEl.className = 'md';
          if (ev.thinking) {
            live.thinkingDetails.classList.remove('hidden');
            live.thinkingBody.textContent = ev.thinking;
          }
          if (ev.error) {
            live.textEl.innerHTML = `<p class="msg-error">❌ ${escapeHtml(ev.error)}</p>`;
          } else if (ev.aborted) {
            live.textEl.innerHTML = '<p>⏹ 已中断</p>';
          } else {
            live.textEl.innerHTML = renderMarkdown(ev.text || '（完成，无文本输出）');
          }
          if (ev.footer || ev.cost) {
            live.bubble.appendChild(createCostFooterElement(ev.footer || '', ev.cost));
          }
          live.time.textContent = formatTime(ev.timestamp || Date.now());
        } else {
          appendAssistantMessage({
            text: ev.text,
            thinking: ev.thinking,
            aborted: ev.aborted,
            error: ev.error,
            footer: ev.footer,
            turnCost: ev.cost,
            timestamp: ev.timestamp,
          });
        }
        scrollToBottom();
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
          toast(`⚠️ 工具 ${ev.approval.toolName} 等待确认`, 4000);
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

  function connectSSE() {
    if (state.es) state.es.close();
    const url = `/api/events?token=${encodeURIComponent(state.token)}`;
    const es = new EventSource(url);
    state.es = es;
    es.onopen = () => {
      const isReconnect = state.sseOpenedOnce;
      state.sseOpenedOnce = true;
      els.connDot.classList.add('on');
      els.connDot.classList.remove('off');
      els.connText.textContent = '在线';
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
      els.connDot.classList.remove('on');
      els.connDot.classList.add('off');
      els.connText.textContent = '重连中…';
    };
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

  // ---------------------------------------------------------------------------
  // 斜杠命令自动补全
  // ---------------------------------------------------------------------------
  function closeCmdMenu() {
    state.cmdOpen = false;
    state.cmdItems = [];
    els.cmdMenu.classList.add('hidden');
    els.cmdMenu.innerHTML = '';
  }

  function setCmdActive(idx) {
    state.cmdIndex = idx;
    [...els.cmdMenu.children].forEach((el, i) => {
      el.classList.toggle('active', i === idx);
    });
  }

  function renderCmdMenu() {
    els.cmdMenu.innerHTML = '';
    state.cmdItems.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cmd-item${idx === state.cmdIndex ? ' active' : ''}`;
      const name = document.createElement('span');
      name.className = 'cmd-name';
      name.textContent = item.cmd;
      const desc = document.createElement('span');
      desc.className = 'cmd-desc';
      desc.textContent = item.desc;
      btn.appendChild(name);
      btn.appendChild(desc);
      // 用 pointerdown 立即填充：移动端键盘弹出时也能避免 blur/布局跳动导致点击丢失
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        chooseCommand(item);
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (state.cmdOpen) chooseCommand(item);
      });
      btn.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (state.cmdOpen) chooseCommand(item);
      });
      btn.addEventListener('mouseenter', () => setCmdActive(idx));
      els.cmdMenu.appendChild(btn);
    });
  }

  function updateCmdMenu() {
    const val = els.promptInput.value;
    if (!val.startsWith('/') || /\s/.test(val)) {
      closeCmdMenu();
      return;
    }
    const q = val.toLowerCase();
    const items = COMMANDS.filter((c) => c.cmd.startsWith(q));
    if (items.length === 0) {
      closeCmdMenu();
      return;
    }
    state.cmdItems = items;
    if (state.cmdIndex >= items.length) state.cmdIndex = 0;
    state.cmdOpen = true;
    renderCmdMenu();
    els.cmdMenu.classList.remove('hidden');
  }

  function chooseCommand(item) {
    els.promptInput.value = item.cmd + (item.needsArg ? ' ' : '');
    autoResizeInput();
    closeCmdMenu();
    els.promptInput.focus();
  }

  // ---------------------------------------------------------------------------
  // 交互动作
  // ---------------------------------------------------------------------------
  async function switchSession(session) {
    if (state.running) {
      toast('当前有任务运行中，无法切换会话');
      return;
    }
    if (session.file === state.activeFile) {
      closeSidebar();
      return;
    }
    try {
      const data = await api('/api/session/switch', {
        method: 'POST',
        body: JSON.stringify({ file: session.fileName }),
      });
      applyState(data);
      closeSidebar();
      await refreshAll();
      toast('已切换当前会话（Telegram 同步）');
    } catch (err) {
      toast(err.message || '切换会话失败');
    }
  }

  async function renameSession(session) {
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

  async function archiveSession(session, archived) {
    try {
      await api('/api/session/archive', {
        method: 'POST',
        body: JSON.stringify({ file: session.fileName, archived }),
      });
      session.archived = archived;
      renderSessions();
      toast(archived ? '已归档会话（内容保留，可随时展开）' : '已取消归档');
    } catch (err) {
      toast(err.message || '归档失败');
    }
  }

  async function deleteSession(session) {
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
      closeSidebar();
      await refreshAll();
      toast(data.startedNew ? '已删除当前会话并开启新会话' : '已删除会话');
    } catch (err) {
      toast(err.message || '删除失败');
    }
  }

  async function newSession() {
    if (state.running) {
      toast('当前有任务运行中，无法新建会话');
      return;
    }
    try {
      const data = await api('/api/session/new', { method: 'POST', body: '{}' });
      applyState(data);
      closeSidebar();
      await refreshAll();
      toast('已开启全新会话');
    } catch (err) {
      toast(err.message || '新建会话失败');
    }
  }

  async function stopTask() {
    try {
      await api('/api/stop', { method: 'POST', body: '{}' });
      toast('正在中断当前任务…');
    } catch (err) {
      toast(err.message || '停止失败');
    }
  }

  function autoResizeInput() {
    els.promptInput.style.height = 'auto';
    els.promptInput.style.height = `${Math.min(els.promptInput.scrollHeight, 180)}px`;
  }

  function renderImagePreviews() {
    els.imagePreview.innerHTML = '';
    if (!state.pendingImages.length) {
      els.imagePreview.classList.add('hidden');
      return;
    }
    els.imagePreview.classList.remove('hidden');
    state.pendingImages.forEach((img, idx) => {
      const item = document.createElement('div');
      item.className = 'preview-item';
      const el = document.createElement('img');
      el.src = `data:${img.mimeType};base64,${img.data}`;
      el.alt = img.name || '图片';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = '移除';
      remove.addEventListener('click', () => {
        state.pendingImages.splice(idx, 1);
        renderImagePreviews();
      });
      item.appendChild(el);
      item.appendChild(remove);
      els.imagePreview.appendChild(item);
    });
  }

  function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
      reader.readAsDataURL(file);
    });
  }

  async function handleFiles(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    if (state.pendingImages.length + files.length > 8) {
      toast('单次最多发送 8 张图片');
      els.fileInput.value = '';
      return;
    }
    for (const file of files) {
      if (!file.type.startsWith('image/')) {
        toast(`跳过非图片文件：${file.name}`);
        continue;
      }
      if (file.size > 10 * 1024 * 1024) {
        toast(`图片过大（>10MB）：${file.name}`);
        continue;
      }
      try {
        const dataUrl = await readFileAsDataURL(file);
        const comma = dataUrl.indexOf(',');
        if (comma < 0) continue;
        const data = dataUrl.slice(comma + 1);
        state.pendingImages.push({ data, mimeType: file.type, name: file.name });
      } catch (err) {
        toast(err.message || '读取图片失败');
      }
    }
    els.fileInput.value = '';
    renderImagePreviews();
  }

  async function runSlashCommand(text) {
    closeCmdMenu();
    try {
      const data = await api('/api/command', {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      const verb = text.split(/\s+/)[0];
      if (verb === '/new' || verb === '/clear' || verb === '/compress') {
        await refreshAll();
      } else if (verb === '/model') {
        await refreshState();
      } else if (verb === '/schedule') {
        await refreshSchedules();
      }
      if (data.entry) {
        renderCommandEntry(data.entry);
      } else if (data.output) {
        removeEmptyState();
        appendUserMessage({ text, timestamp: Date.now(), images: [] });
        appendAssistantMessage({ text: data.output, timestamp: Date.now() + 1 });
      }
    } catch (err) {
      toast(err.message || '指令执行失败');
    }
  }

  async function sendPrompt() {
    const text = els.promptInput.value.trim();
    const images = state.pendingImages.map((img) => ({ data: img.data, mimeType: img.mimeType }));
    if (!text && images.length === 0) return;
    if (els.sendBtn.disabled) return;
    els.sendBtn.disabled = true;
    try {
      if (text.startsWith('/') && images.length === 0) {
        await runSlashCommand(text);
      } else {
        // 先渲染乐观气泡并登记，避免 SSE user_message 抢先到达造成重复渲染
        const imagesForBubble = state.pendingImages.map((img) => ({
          data: img.data,
          mimeType: img.mimeType,
        }));
        removeEmptyState();
        const { row, timeEl } = appendUserMessage({
          text,
          timestamp: Date.now(),
          images: imagesForBubble,
        });
        const optimistic = { text, row, timeEl };
        state.optimistic.push(optimistic);
        try {
          await api('/api/prompt', {
            method: 'POST',
            body: JSON.stringify({
              text,
              images,
              sessionFile: state.activeFile ? state.activeFile.split('/').pop() : undefined,
            }),
          });
        } catch (err) {
          // 发送失败：移除对应的乐观气泡
          const idx = state.optimistic.indexOf(optimistic);
          if (idx >= 0) state.optimistic.splice(idx, 1);
          row.remove();
          throw err;
        }
      }
      els.promptInput.value = '';
      autoResizeInput();
      closeCmdMenu();
      state.pendingImages = [];
      renderImagePreviews();
    } catch (err) {
      toast(err.message || '发送失败');
    } finally {
      els.sendBtn.disabled = false;
      els.promptInput.focus();
    }
  }

  // ---------------------------------------------------------------------------
  // 事件绑定 & 启动
  // ---------------------------------------------------------------------------
  els.loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    login(els.loginToken.value);
  });
  els.menuBtn.addEventListener('click', openSidebar);
  els.sidebarClose.addEventListener('click', closeSidebar);
  els.overlay.addEventListener('click', closeSidebar);
  els.newSession.addEventListener('click', newSession);
  els.stopBtn.addEventListener('click', stopTask);
  els.notifyBtn.addEventListener('click', requestNotify);
  updateNotifyBtn();
  els.search.addEventListener('input', () => {
    state.search = els.search.value;
    renderSessions();
  });
  els.fileInput.addEventListener('change', () => handleFiles(els.fileInput.files));
  els.promptInput.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [];
    if (cd.items && cd.items.length) {
      for (const item of cd.items) {
        if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    } else if (cd.files && cd.files.length) {
      for (const file of cd.files) {
        if (file.type && file.type.startsWith('image/')) files.push(file);
      }
    }
    if (files.length === 0) return;
    e.preventDefault();
    handleFiles(files);
  });
  els.confirmCancel.addEventListener('click', () => closeModal(false));
  els.confirmOk.addEventListener('click', () => closeModal(true));
  els.confirmModal.addEventListener('click', (e) => {
    if (e.target === els.confirmModal) closeModal(false);
  });
  document.addEventListener('keydown', (e) => {
    if (els.confirmModal.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal(false);
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      closeModal(true);
    }
  });
  els.sendBtn.addEventListener('click', sendPrompt);
  els.promptInput.addEventListener('input', () => {
    autoResizeInput();
    updateCmdMenu();
  });
  els.promptInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    // Shift+Enter 发送；单独 Enter 保持换行
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault();
      closeCmdMenu();
      sendPrompt();
      return;
    }
    if (state.cmdOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.cmdIndex = (state.cmdIndex + 1) % state.cmdItems.length;
        renderCmdMenu();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.cmdIndex = (state.cmdIndex - 1 + state.cmdItems.length) % state.cmdItems.length;
        renderCmdMenu();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeCmdMenu();
        return;
      }
      if (e.key === 'Tab') {
        const selected = state.cmdItems[state.cmdIndex];
        if (selected) {
          e.preventDefault();
          chooseCommand(selected);
          return;
        }
      }
    }
    // Enter 保持换行；仅点击发送按钮发送
  });

  document.addEventListener('visibilitychange', () => {
    if (!state.token || els.app.classList.contains('hidden')) return;
    if (document.hidden) {
      notifyPendingApprovals();
    } else {
      requestResumeRefresh().catch(() => {});
    }
  });
  window.addEventListener('blur', () => {
    if (!state.token || els.app.classList.contains('hidden')) return;
    notifyPendingApprovals();
  });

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
    login(saved);
  } else {
    els.loginToken.focus();
  }
})();
