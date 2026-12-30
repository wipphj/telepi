// 输入区：自动高度、斜杠命令补全、图片附件、发送
import { state, prefs } from './state.js';
import { api } from './api.js';
import { els, toast } from './ui.js';
import {
  appendUserMessage,
  appendAssistantMessage,
  renderCommandEntry,
  removeEmptyState,
} from './messages.js';
import { jumpToBottom } from './scroll.js';
import { refreshAll, refreshState, refreshSchedules } from './data.js';

const COMMANDS = [
  { cmd: '/new', desc: '开启全新会话（旧会话存档）' },
  { cmd: '/compress', desc: '手动压缩上下文' },
  { cmd: '/model', desc: '查看/切换模型（如 /model amd）', needsArg: true },
  { cmd: '/status', desc: '查看会话状态与系统负载' },
  { cmd: '/schedule', desc: '查看/管理定时提醒（list/cancel/enable/disable）', needsArg: true },
  { cmd: '/session', desc: '显示当前会话文件与 ID' },
  { cmd: '/stop', desc: '中断当前任务' },
];

function autoResizeInput() {
  els.promptInput.style.height = 'auto';
  els.promptInput.style.height = `${Math.min(els.promptInput.scrollHeight, 180)}px`;
}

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

function chooseCommand(item) {
  els.promptInput.value = item.cmd + (item.needsArg ? ' ' : '');
  autoResizeInput();
  closeCmdMenu();
  els.promptInput.focus();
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
    remove.setAttribute('aria-label', '移除图片');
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

async function sendPrompt(overrideText = null) {
  const fromInput = overrideText === null;
  const text = (fromInput ? els.promptInput.value : String(overrideText)).trim();
  const images = fromInput
    ? state.pendingImages.map((img) => ({ data: img.data, mimeType: img.mimeType }))
    : [];
  if (!text && images.length === 0) return;
  if (els.sendBtn.disabled) return;
  els.sendBtn.disabled = true;
  try {
    if (text.startsWith('/') && images.length === 0 && fromInput) {
      await runSlashCommand(text);
    } else {
      // 先渲染乐观气泡并登记，避免 SSE user_message 抢先到达造成重复渲染
      const imagesForBubble = fromInput
        ? state.pendingImages.map((img) => ({ data: img.data, mimeType: img.mimeType }))
        : [];
      removeEmptyState();
      const { row, timeEl } = appendUserMessage({
        text,
        timestamp: Date.now(),
        images: imagesForBubble,
      });
      const optimistic = { text, row, timeEl };
      state.optimistic.push(optimistic);
      jumpToBottom();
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
    if (fromInput) {
      els.promptInput.value = '';
      autoResizeInput();
      closeCmdMenu();
      state.pendingImages = [];
      renderImagePreviews();
    }
  } catch (err) {
    toast(err.message || '发送失败');
  } finally {
    els.sendBtn.disabled = false;
    els.promptInput.focus();
  }
}

export function setPromptText(text) {
  els.promptInput.value = String(text ?? '');
  autoResizeInput();
  els.promptInput.focus();
  closeCmdMenu();
  // 光标移到末尾
  const len = els.promptInput.value.length;
  try {
    els.promptInput.setSelectionRange(len, len);
  } catch {
    /* ignore */
  }
}

export function retryPrompt(text) {
  const value = String(text || state.lastUserText || '').trim();
  if (!value) {
    toast('没有可重试的消息');
    return;
  }
  sendPrompt(value);
}

export function initComposer() {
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
  els.sendBtn.addEventListener('click', () => sendPrompt());
  els.promptInput.addEventListener('input', () => {
    autoResizeInput();
    updateCmdMenu();
  });
  els.promptInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const wantsSend = prefs.enterToSend ? e.key === 'Enter' && !e.shiftKey : e.key === 'Enter' && e.shiftKey;
    if (wantsSend) {
      if (state.cmdOpen && prefs.enterToSend) {
        const selected = state.cmdItems[state.cmdIndex];
        if (selected) {
          e.preventDefault();
          chooseCommand(selected);
          return;
        }
      }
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
  });
}

export { renderImagePreviews };
