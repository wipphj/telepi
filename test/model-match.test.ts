import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchModels, type ModelRef } from '../src/model-match.js';

const models: ModelRef[] = [
  { provider: 'deepseek', id: 'deepseek-flash' },
  { provider: 'deepseek', id: 'deepseek-v4-pro' },
  { provider: 'magpie', id: 'deepseek/deepseek-flash' },
  { provider: 'magpie', id: 'workbuddy/qwen4-max' },
  { provider: 'magpie', id: 'workbuddy/deepseek-v4.1-flash' },
];

test('完整 provider/id 精确匹配（id 含斜杠）', () => {
  const hits = matchModels(models, 'magpie/workbuddy/deepseek-v4.1-flash');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.id, 'workbuddy/deepseek-v4.1-flash');
});

test('完整 provider/id 精确匹配不混淆同 id 的其他 provider', () => {
  const hits = matchModels(models, 'deepseek/deepseek-flash');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.provider, 'deepseek');
  const hits2 = matchModels(models, 'magpie/deepseek/deepseek-flash');
  assert.equal(hits2.length, 1);
  assert.equal(hits2[0]?.provider, 'magpie');
});

test('provider 前缀 + 部分 id', () => {
  const hits = matchModels(models, 'magpie/qwen4');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.id, 'workbuddy/qwen4-max');
});

test('单段 id 子串匹配', () => {
  const hits = matchModels(models, 'qwen4');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.provider, 'magpie');
});

test('无匹配', () => {
  assert.deepEqual(matchModels(models, 'nope'), []);
});
