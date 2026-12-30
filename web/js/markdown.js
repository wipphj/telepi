// Markdown 轻量渲染（无外部依赖；先转义再格式化，链接仅允许 http/https）
import { escapeHtml } from './util.js';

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

export { renderInline, renderMarkdown };
