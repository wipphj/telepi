import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyThinking } from '../src/thinking.js';

test('纯确认/催促 → low', () => {
  for (const t of ['好的', 'ok', '收到！', '继续', '谢谢']) {
    const d = classifyThinking(t);
    assert.equal(d.level, 'low', `${t} → ${d.level}`);
  }
});

test('斜杠指令 → low', () => {
  const d = classifyThinking('/status');
  assert.equal(d.level, 'low');
});

test('复杂多信号 → high', () => {
  const t =
    '为什么这个 systemd 服务重启后缓存命中率掉了？帮我排查一下根因，' +
    '并给出重构方案，权衡一下延迟和吞吐，最好给出完整代码。';
  const d = classifyThinking(t);
  assert.equal(d.level, 'high', `${d.level} score=${d.score} reason=${d.reason}`);
  assert.ok(d.score >= 2);
  assert.ok(d.reason.length > 0);
});

test('单信号 → medium', () => {
  const d = classifyThinking('这个接口的延迟有点高，优化一下');
  assert.equal(d.level, 'medium', `${d.level} score=${d.score}`);
});

test('无信号短句 → low', () => {
  const d = classifyThinking('看下今天的日志');
  assert.equal(d.level, 'low');
});

test('续跑：上一轮 high + "继续" → 保持 high', () => {
  const d = classifyThinking('继续', { previousLevel: 'high' });
  assert.equal(d.level, 'high');
  assert.equal(d.reason, '延续上一轮高思考');
});

test('续跑：上一轮 medium + "继续" → 仍然 low（不误判）', () => {
  const d = classifyThinking('继续', { previousLevel: 'medium' });
  assert.equal(d.level, 'low');
});

test('模型不支持 high 时降级到 medium', () => {
  const d = classifyThinking(
    '为什么这个方案会有并发一致性问题？排查根因并给出重构方案和权衡分析。',
    { available: ['none', 'low', 'medium'] }
  );
  assert.equal(d.level, 'medium', `got ${d.level}`);
});

test('长文本加权：即使无关键词也升到 medium', () => {
  const d = classifyThinking('a'.repeat(320));
  assert.equal(d.level, 'medium', `${d.level} score=${d.score}`);
});
