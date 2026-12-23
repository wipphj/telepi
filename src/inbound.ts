import fs from 'node:fs';
import path from 'node:path';
import type { FileLogger } from './logger.js';
import type { TelegramClient } from './tg.js';
import {
  MAX_INBOUND_IMAGES,
  TG_MAX_DOWNLOAD_BYTES,
  buildInboundPrompt,
  sanitizeFileName,
  type InboundAttachmentRef,
  type OutboundFileInfo,
  type PromptImage,
} from './attachments.js';

export interface PreparedInbound {
  promptText: string;
  images: PromptImage[];
  /** 临时目录，任务结束后清理 */
  dir?: string;
}

/**
 * 入站附件处理器：把 TG 的 photo/document 统一下载到本地临时目录，
 * 图片转 base64 作为 Pi ImageContent，其余文件保存为本地路径供 agent 读取。
 */
export class InboundProcessor {
  constructor(
    private readonly tg: TelegramClient,
    private readonly logger: FileLogger,
    private readonly baseDir: string,
    private readonly maxBytes: number = TG_MAX_DOWNLOAD_BYTES
  ) {}

  async prepare(
    chatId: number,
    caption: string,
    refs: readonly InboundAttachmentRef[]
  ): Promise<PreparedInbound> {
    if (refs.length === 0) return { promptText: caption, images: [] };

    const dir = path.join(
      this.baseDir,
      `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    await fs.promises.mkdir(dir, { recursive: true });

    const images: PromptImage[] = [];
    const files: OutboundFileInfo[] = [];
    let totalBytes = 0;

    try {
      for (const ref of refs) {
        const meta = await this.tg.getFile(ref.fileId);
        if (meta.file_size && meta.file_size > this.maxBytes) {
          throw new Error(`文件过大，Telegram Bot 下载上限为 ${this.maxBytes} 字节`);
        }
        if (!meta.file_path) throw new Error('Telegram 未返回文件下载路径');

        const buf = await this.tg.downloadFile(meta.file_path, this.maxBytes);
        totalBytes += buf.length;

        if (ref.kind === 'photo') {
          if (images.length >= MAX_INBOUND_IMAGES) {
            throw new Error(`单次最多接收 ${MAX_INBOUND_IMAGES} 张图片`);
          }
          images.push({ data: buf.toString('base64'), mimeType: 'image/jpeg' });
          continue;
        }

        const fileName = sanitizeFileName(ref.fileName ?? path.basename(meta.file_path));
        const dest = path.join(dir, fileName);
        await fs.promises.writeFile(dest, buf);
        files.push({
          fileName,
          mimeType: ref.mimeType,
          size: buf.length,
          path: dest,
        });

        // 以文件形式发送的图片也交给模型直接看图
        if (ref.mimeType?.startsWith('image/')) {
          if (images.length >= MAX_INBOUND_IMAGES) {
            throw new Error(`单次最多接收 ${MAX_INBOUND_IMAGES} 张图片`);
          }
          images.push({ data: buf.toString('base64'), mimeType: ref.mimeType });
        }
      }

      const promptText = buildInboundPrompt(caption, images.length, files);
      this.logger.log('INFO', 'INBOUND_READY', {
        chatId,
        images: images.length,
        files: files.length,
        totalBytes,
      });
      return { promptText, images, dir };
    } catch (err) {
      await this.cleanup(dir);
      throw err;
    }
  }

  async cleanup(dir: string | undefined): Promise<void> {
    if (!dir) return;
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
    } catch (err) {
      this.logger.log('WARN', 'INBOUND_CLEANUP_FAILED', {
        dir,
        error: (err as Error).message,
      });
    }
  }
}
