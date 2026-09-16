import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from '../src/state.js';

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-state-')), 'state.json');
}

test('StateStore: 初始 offset 为 0', () => {
  const s = new StateStore(tmpFile());
  assert.equal(s.load(), 0);
  assert.equal(s.get(), 0);
});

test('StateStore: 只前进不后退（旧 offset 不能覆盖新 offset）', () => {
  const f = tmpFile();
  const s = new StateStore(f);
  s.load();
  s.update(10);
  s.update(5); // 旧值，应被忽略
  s.save();
  const s2 = new StateStore(f);
  assert.equal(s2.load(), 10);
});

test('StateStore: 持久化后恢复', () => {
  const f = tmpFile();
  const s = new StateStore(f);
  s.load();
  s.update(42);
  s.save();
  const s2 = new StateStore(f);
  assert.equal(s2.load(), 42);
});

test('StateStore: 损坏文件从 0 开始', () => {
  const f = tmpFile();
  fs.writeFileSync(f, '{{{not json');
  const s = new StateStore(f);
  assert.equal(s.load(), 0);
});

test('StateStore: 原子写不留 .tmp 残留', () => {
  const f = tmpFile();
  const s = new StateStore(f);
  s.load();
  s.update(7);
  s.save();
  assert.ok(!fs.existsSync(`${f}.tmp`));
  assert.ok(fs.existsSync(f));
});
