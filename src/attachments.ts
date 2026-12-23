import fs from 'node:fs';
import path from 'node:path';

/** Telegram Bot API 标准限制 */
export const TG_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const TG_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_INBOUND_IMAGES = 8;

export interface PromptImage {
  /** base64 编码的图片数据（对应 Pi ImageContent.data） */
  data: string;
  mimeType: string;
}

export interface InboundAttachmentRef {
  kind: 'photo' | 'document';
  fileId: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
}

export interface TgPhotoLike {
  file_id: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TgDocumentLike {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface AttachmentSourceMessage {
  photo?: TgPhotoLike[];
  document?: TgDocumentLike;
}

export interface OutboundFileInfo {
  fileName: string;
  mimeType?: string;
  size: number;
  path: string;
}

export type ResolvedFileResult =
  | { ok: true; path: string; name: string; size: number }
  | { ok: false; error: string };

/** 清理 Telegram 提供的文件名，防止路径穿越/控制字符 */
export function sanitizeFileName(raw: string | undefined): string {
  let name = path.basename((raw ?? '').trim() || 'file');
  name = name.replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_').trim();
  name = name.replace(/^\.+/, '').replace(/\.+$/, '');
  if (!name) name = 'file';
  if (name.length > 120) {
    const ext = path.extname(name);
    const extSafe = ext.length <= 16 ? ext : '';
    name = name.slice(0, 120 - extSafe.length) + extSafe;
  }
  return name;
}

/** 从 Telegram message 中提取附件描述（图片取分辨率最大的一张） */
export function extractAttachmentRefs(msg: AttachmentSourceMessage): InboundAttachmentRef[] {
  const refs: InboundAttachmentRef[] = [];
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    let best = msg.photo[0]!;
    for (const p of msg.photo) {
      const bestScore = (best.width ?? 0) * (best.height ?? 0) || (best.file_size ?? 0);
      const pScore = (p.width ?? 0) * (p.height ?? 0) || (p.file_size ?? 0);
      if (pScore > bestScore) best = p;
    }
    if (best.file_id) {
      refs.push({
        kind: 'photo',
        fileId: best.file_id,
        mimeType: 'image/jpeg',
        fileSize: best.file_size,
      });
    }
  }
  const doc = msg.document;
  if (doc && doc.file_id) {
    refs.push({
      kind: 'document',
      fileId: doc.file_id,
      fileName: sanitizeFileName(doc.file_name),
      mimeType: doc.mime_type,
      fileSize: doc.file_size,
    });
  }
  return refs;
}

/** 构造带附件说明的 prompt：保留用户 caption，并列出已保存到本地的文件路径 */
export function buildInboundPrompt(
  caption: string,
  imageCount: number,
  files: readonly OutboundFileInfo[]
): string {
  const base = caption.trim();
  let text = base;
  if (!text) {
    if (imageCount > 0 && files.length === 0) text = '请查看我发送的图片。';
    else if (imageCount === 0 && files.length > 0) text = '请查看我发送的附件文件。';
    else text = '请查看我发送的图片和附件文件。';
  }
  if (files.length > 0) {
    const lines = files.map((f) => {
      const meta = [f.mimeType ?? 'application/octet-stream', `${f.size} bytes`].join(', ');
      return `- ${f.fileName}: ${f.path} (${meta})`;
    });
    text += `\n\n发送的附件文件（已保存到本地，可读取/处理）：\n${lines.join('\n')}`;
  }
  return text;
}

/** 截断且不切断 UTF-16 代理对 */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = s.slice(0, max);
  const code = cut.charCodeAt(cut.length - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 解析并校验 send_file 的目标路径：
 * - 相对路径按 cwd 解析；
 * - realpath 后必须位于允许的目录根内（防 ../ 和符号链接逃逸）；
 * - 必须是普通文件且不超过 maxBytes。
 */
export function resolveAllowedFilePath(
  input: string,
  allowedRoots: readonly string[],
  cwd: string,
  maxBytes = TG_MAX_UPLOAD_BYTES
): ResolvedFileResult {
  const raw = input.trim();
  if (!raw) return { ok: false, error: '文件路径不能为空' };

  const candidate = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  let realPath: string;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: `文件不存在或无法访问：${raw}` };
  }

  const roots = allowedRoots.length > 0 ? allowedRoots : [cwd];
  const realRoots: string[] = [];
  for (const root of roots) {
    try {
      realRoots.push(fs.realpathSync(root));
    } catch {
      const resolved = path.resolve(root);
      if (fs.existsSync(resolved)) realRoots.push(fs.realpathSync(resolved));
    }
  }

  if (!realRoots.some((root) => isInside(root, realPath))) {
    return { ok: false, error: '路径不在允许发送的目录范围内' };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { ok: false, error: `文件不存在或无法访问：${raw}` };
  }
  if (!stat.isFile()) return { ok: false, error: '只能发送普通文件' };
  if (stat.size > maxBytes) {
    return {
      ok: false,
      error: `文件过大（${formatBytes(stat.size)}），上限 ${formatBytes(maxBytes)}`,
    };
  }

  return { ok: true, path: realPath, name: path.basename(realPath), size: stat.size };
}
