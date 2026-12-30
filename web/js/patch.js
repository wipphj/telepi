// 历史消息合并 / 签名 / 增量 patch 判定（纯逻辑，可在 Node 单测中直接 import）
import { hashString } from './util.js';

/** 合并同一 turn 内连续的 assistant 消息（工具调用循环产生的多条） */
export function mergeConsecutiveAssistants(messages) {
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

export function toolCallsSignature(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
  return toolCalls
    .map((tc) =>
      [
        tc.id || '',
        tc.name || '',
        hashString(tc.summary || ''),
        tc.isError ? 1 : 0,
        hashString(tc.args || ''),
        hashString(tc.result || ''),
      ].join('\u0002')
    )
    .join('\u0003');
}

export function imagesSignature(images) {
  if (!Array.isArray(images) || images.length === 0) return '';
  return images
    .map((img) => {
      const data = img && typeof img.data === 'string' ? img.data : '';
      return `${(img && img.mimeType) || ''}:${hashString(data)}`;
    })
    .join('\u0002');
}

/** 历史消息签名：用哈希替代整段文本拼接，避免大历史每次刷新构造 MB 级字符串 */
export function historyMessageSignature(msg) {
  if (msg.role === 'user') {
    return [
      'u',
      msg.timestamp || 0,
      hashString(msg.text || ''),
      imagesSignature(msg.images),
    ].join('\u0001');
  }
  return [
    'a',
    msg.timestamp || 0,
    hashString(msg.text || ''),
    hashString(msg.thinking || ''),
    hashString(msg.footer || ''),
    msg.turnCost ? hashString(JSON.stringify(msg.turnCost)) : '',
    toolCallsSignature(msg.toolCalls),
  ].join('\u0001');
}

// 比较已渲染历史消息与最新历史的签名，决定跳过/增量补尾/全量重建。
export function planMessagePatch(prevSigs, nextSigs) {
  const prevLen = prevSigs.length;
  const nextLen = nextSigs.length;
  let keep = 0;
  while (keep < prevLen && keep < nextLen && prevSigs[keep] === nextSigs[keep]) keep++;
  if (keep === nextLen && prevLen === nextLen) return { mode: 'noop', keep };
  if (keep === prevLen && nextLen >= prevLen) return { mode: 'patch', keep };
  if (keep >= prevLen - 1 && nextLen > keep) return { mode: 'patch', keep };
  return { mode: 'full', keep: 0 };
}
