import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitText, truncate, TG_MAX_TEXT } from '../src/tg.js';

test('truncate: 不超限时原样返回', () => {
  assert.equal(truncate('abc', 5), 'abc');
});

test('truncate: 截断且不切断代理对', () => {
  const emoji = 'a😀b'; // 😀 = surrogate pair
  const cut = truncate(emoji, 2);
  assert.equal(cut, 'a');
});

test('splitText: 短文本单片返回', () => {
  assert.deepEqual(splitText('hello'), ['hello']);
});

test('splitText: 长文本按上限分片，优先换行处切', () => {
  const text = 'x'.repeat(TG_MAX_TEXT + 100);
  const parts = splitText(text);
  assert.ok(parts.length >= 2);
  assert.ok(parts.every((p) => p.length <= TG_MAX_TEXT));
  assert.equal(parts.join(''), text);
});

test('splitText: 换行附近切开', () => {
  const text = 'a'.repeat(TG_MAX_TEXT - 10) + '\n' + 'b'.repeat(20);
  const parts = splitText(text);
  assert.equal(parts.length, 2);
  assert.ok(parts[0]!.endsWith('\n'));
  assert.equal(parts[1], 'b'.repeat(20));
});

test('splitText: 分片不切断代理对', () => {
  const emoji = '😀';
  const text = 'a'.repeat(TG_MAX_TEXT - 1) + emoji + 'b'.repeat(10);
  const parts = splitText(text);
  assert.equal(parts.join(''), text);
  for (const p of parts) {
    const code = p.charCodeAt(p.length - 1);
    assert.ok(!(code >= 0xd800 && code <= 0xdbff), '末尾不能是高代理项');
  }
});
