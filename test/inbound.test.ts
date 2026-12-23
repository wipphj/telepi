import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InboundProcessor } from '../src/inbound.js';
import type { FileLogger } from '../src/logger.js';
import type { TgFile, TelegramClient } from '../src/tg.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'telepi-inbound-'));
}

const noopLogger = {
  log: () => undefined,
} as unknown as FileLogger;

function fakeTg(files: Record<string, { path: string; data: Buffer; size?: number }>): TelegramClient {
  return {
    async getFile(fileId: string): Promise<TgFile> {
      const f = files[fileId];
      if (!f) throw new Error('file not found');
      return { file_id: fileId, file_path: f.path, file_size: f.size ?? f.data.length };
    },
    async downloadFile(filePath: string, maxBytes: number): Promise<Buffer> {
      const entry = Object.values(files).find((f) => f.path === filePath);
      if (!entry) throw new Error('download 404');
      if (entry.data.length > maxBytes) throw new Error('too large');
      return entry.data;
    },
  } as unknown as TelegramClient;
}

test('InboundProcessor: 图片转为 base64 ImageContent', async () => {
  const base = tmpDir();
  const img = Buffer.from('fake-jpeg-bytes');
  const tg = fakeTg({ photo1: { path: 'photos/p1.jpg', data: img } });
  const proc = new InboundProcessor(tg, noopLogger, base);

  const res = await proc.prepare(1, '看看这个', [{ kind: 'photo', fileId: 'photo1' }]);
  assert.equal(res.promptText, '看看这个');
  assert.equal(res.images.length, 1);
  assert.equal(res.images[0]!.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(res.images[0]!.data, 'base64').toString(), 'fake-jpeg-bytes');
  assert.ok(res.dir && fs.existsSync(res.dir));

  await proc.cleanup(res.dir);
  assert.equal(fs.existsSync(res.dir!), false);
});

test('InboundProcessor: 文档保存到本地并把路径写入 prompt', async () => {
  const base = tmpDir();
  const data = Buffer.from('%PDF-1.4 demo');
  const tg = fakeTg({ doc1: { path: 'documents/report.pdf', data } });
  const proc = new InboundProcessor(tg, noopLogger, base);

  const res = await proc.prepare(1, '', [
    { kind: 'document', fileId: 'doc1', fileName: 'report.pdf', mimeType: 'application/pdf' },
  ]);
  assert.equal(res.images.length, 0);
  assert.match(res.promptText, /report\.pdf/);
  assert.match(res.promptText, /application\/pdf/);
  assert.ok(res.dir);
  const saved = path.join(res.dir!, 'report.pdf');
  assert.equal(fs.readFileSync(saved, 'utf-8'), '%PDF-1.4 demo');
  await proc.cleanup(res.dir);
  assert.equal(fs.existsSync(res.dir!), false);
});

test('InboundProcessor: 以文件发送的图片既保存文件又传给模型', async () => {
  const base = tmpDir();
  const tg = fakeTg({ imgDoc: { path: 'documents/cat.png', data: Buffer.from('png') } });
  const proc = new InboundProcessor(tg, noopLogger, base);

  const res = await proc.prepare(1, '', [
    { kind: 'document', fileId: 'imgDoc', fileName: 'cat.png', mimeType: 'image/png' },
  ]);
  assert.equal(res.images.length, 1);
  assert.equal(res.images[0]!.mimeType, 'image/png');
  assert.match(res.promptText, /cat\.png/);
  await proc.cleanup(res.dir);
});

test('InboundProcessor: 下载失败时清理临时目录并抛错', async () => {
  const base = tmpDir();
  const tg = fakeTg({});
  const proc = new InboundProcessor(tg, noopLogger, base);

  await assert.rejects(
    proc.prepare(1, '', [{ kind: 'photo', fileId: 'missing' }]),
    /file not found/
  );
  assert.deepEqual(fs.readdirSync(base), []);
});

test('InboundProcessor: 超过下载大小上限拒绝', async () => {
  const base = tmpDir();
  const tg = fakeTg({ big: { path: 'documents/big.bin', data: Buffer.alloc(100) } });
  const proc = new InboundProcessor(tg, noopLogger, base, 10);

  await assert.rejects(
    proc.prepare(1, '', [{ kind: 'document', fileId: 'big', fileName: 'big.bin' }]),
    /文件过大/
  );
  assert.deepEqual(fs.readdirSync(base), []);
});
