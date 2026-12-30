import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown as renderMarkdownModule } from '../web/js/markdown.js';

// 前端模块化后无构建链，直接 import 浏览器端 Markdown 渲染模块（ES module）
const renderMarkdown = renderMarkdownModule as (src: string) => string;

test('renderMarkdown: 有序列表项之间有空行时仍是同一个列表，不会每项都从 1 重新编号', () => {
  const html = renderMarkdown('1. 第一\n\n2. 第二\n\n3. 第三');
  assert.equal(html, '<ol><li>第一</li><li>第二</li><li>第三</li></ol>');
});

test('renderMarkdown: 有序列表保留起始序号', () => {
  const html = renderMarkdown('3. 从三开始\n\n4. 第四');
  assert.equal(html, '<ol start="3"><li>从三开始</li><li>第四</li></ol>');
});

test('renderMarkdown: 列表项之间的代码块之后有序列表仍保留原序号', () => {
  const html = renderMarkdown('1. 一\n\n```js\nx\n```\n\n3. 三');
  assert.equal(html, '<ol><li>一</li></ol><pre><code>x</code></pre><ol start="3"><li>三</li></ol>');
});

test('renderMarkdown: 嵌套列表按缩进嵌套在父列表项内', () => {
  const html = renderMarkdown('1. 父项：\n   - 子 a\n   - 子 b\n\n2. 第二项');
  assert.equal(
    html,
    '<ol><li>父项：<ul><li>子 a</li><li>子 b</li></ul></li><li>第二项</li></ol>'
  );
});

test('renderMarkdown: 不同标记类型的列表分开渲染', () => {
  const html = renderMarkdown('- a\n- b\n\n1. c\n2. d');
  assert.equal(html, '<ul><li>a</li><li>b</li></ul><ol><li>c</li><li>d</li></ol>');
});
