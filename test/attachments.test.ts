import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildInboundPrompt,
  extractAttachmentRefs,
  formatBytes,
  resolveAllowedFilePath,
  sanitizeFileName,
  truncate,
} from '../src/attachments.js';

function tmpDir(prefix = 'telepi-att-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('sanitizeFileName: 去除路径穿越与控制字符', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('a/b\\c.txt'), 'b_c.txt');
  assert.equal(sanitizeFileName('bad<>:"|?*.jpg'), 'bad_______.jpg');
  assert.equal(sanitizeFileName(''), 'file');
  assert.equal(sanitizeFileName('...'), 'file');
});

test('sanitizeFileName: 超长文件名截断并保留扩展名', () => {
  const name = sanitizeFileName(`${'a'.repeat(300)}.png`);
  assert.ok(name.length <= 120);
  assert.ok(name.endsWith('.png'));
});

test('extractAttachmentRefs: 图片取分辨率最大的一张', () => {
  const refs = extractAttachmentRefs({
    photo: [
      { file_id: 'small', width: 90, height: 90 },
      { file_id: 'large', width: 1280, height: 720, file_size: 1234 },
      { file_id: 'mid', width: 320, height: 180 },
    ],
  });
  assert.equal(refs.length, 1);
  assert.deepEqual(refs[0], {
    kind: 'photo',
    fileId: 'large',
    mimeType: 'image/jpeg',
    fileSize: 1234,
  });
});

test('extractAttachmentRefs: 文档保留文件名/mime/大小', () => {
  const refs = extractAttachmentRefs({
    document: {
      file_id: 'doc1',
      file_name: '../report.pdf',
      mime_type: 'application/pdf',
      file_size: 2048,
    },
  });
  assert.deepEqual(refs, [
    {
      kind: 'document',
      fileId: 'doc1',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      fileSize: 2048,
    },
  ]);
});

test('extractAttachmentRefs: 无附件返回空数组', () => {
  assert.deepEqual(extractAttachmentRefs({}), []);
  assert.deepEqual(extractAttachmentRefs({ photo: [] }), []);
});

test('buildInboundPrompt: 默认文案与附件说明', () => {
  assert.equal(buildInboundPrompt('', 1, []), '请查看我发送的图片。');
  assert.equal(buildInboundPrompt('', 0, []), '请查看我发送的图片和附件文件。');
  assert.equal(
    buildInboundPrompt('', 0, [
      { fileName: 'a.pdf', path: '/tmp/a.pdf', mimeType: 'application/pdf', size: 2048 },
    ]),
    '请查看我发送的附件文件。\n\n发送的附件文件（已保存到本地，可读取/处理）：\n- a.pdf: /tmp/a.pdf (application/pdf, 2048 bytes)'
  );
  assert.match(
    buildInboundPrompt('帮我看下', 1, []),
    /^帮我看下$/
  );
});

test('formatBytes/truncate', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
  assert.equal(truncate('a😀b', 2), 'a');
});

test('resolveAllowedFilePath: 允许 cwd 与 out 目录内文件，拒绝越界/目录/超限', () => {
  const root = tmpDir();
  const cwd = path.join(root, 'work');
  const out = path.join(cwd, 'out');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const insideFile = path.join(cwd, 'note.txt');
  const outFile = path.join(out, 'result.pdf');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(insideFile, 'hello');
  fs.writeFileSync(outFile, 'pdf-data');
  fs.writeFileSync(outsideFile, 'secret');

  const ok1 = resolveAllowedFilePath('note.txt', [cwd, out], cwd);
  assert.equal(ok1.ok, true);
  if (ok1.ok) {
    assert.equal(ok1.name, 'note.txt');
    assert.equal(ok1.size, 5);
  }

  const ok2 = resolveAllowedFilePath(outFile, [cwd, out], cwd);
  assert.equal(ok2.ok, true);

  const escape = resolveAllowedFilePath('../outside/secret.txt', [cwd, out], cwd);
  assert.equal(escape.ok, false);

  const absEscape = resolveAllowedFilePath(outsideFile, [cwd, out], cwd);
  assert.equal(absEscape.ok, false);

  const dirResult = resolveAllowedFilePath('out', [cwd, out], cwd);
  assert.equal(dirResult.ok, false);

  const missing = resolveAllowedFilePath('nope.txt', [cwd, out], cwd);
  assert.equal(missing.ok, false);

  const tooBig = resolveAllowedFilePath('note.txt', [cwd, out], cwd, 2);
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.match(tooBig.error, /文件过大/);

  // 符号链接逃逸：链接本身在 cwd 内，但 realpath 指向外部
  const link = path.join(cwd, 'link.txt');
  fs.symlinkSync(outsideFile, link);
  const symlinkEscape = resolveAllowedFilePath('link.txt', [cwd, out], cwd);
  assert.equal(symlinkEscape.ok, false);
});
