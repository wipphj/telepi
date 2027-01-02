import crypto from 'node:crypto';
import path from 'node:path';
import type { FileLogger } from './logger.js';
import type { TelegramClient } from './tg.js';
import { truncate } from './attachments.js';
import type { EventBus } from './event-bus.js';

export type ApprovalMode = 'off' | 'dangerous' | 'all';

export type ApprovalDecision =
  | { action: 'allow' }
  | { action: 'ask'; reason: string };

export interface ApprovalRequest {
  chatId?: number | null;
  toolName: string;
  input: unknown;
  reason: string;
}

export interface ApprovalOutcome {
  approved: boolean;
  reason?: string;
}

export interface ApprovalBrokerOptions {
  mode: ApprovalMode;
  timeoutMs: number;
  cwd: string;
  /** 额外允许 write/edit 的目录（cwd 始终允许；.env/.git/node_modules 仍询问） */
  writeRoots?: readonly string[];
  tg: TelegramClient;
  logger: FileLogger;
  /** 可选事件总线：向 Web 等渠道广播审批状态 */
  events?: EventBus;
}

export interface ApprovalCallback {
  callbackQueryId: string;
  data: string;
  chatId: number;
}

interface PendingApproval {
  id: string;
  chatId: number;
  messageId: number | null;
  toolName: string;
  promptText: string;
  reason: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
  resolve: (outcome: ApprovalOutcome) => void;
  decided: boolean;
}

const CALLBACK_PREFIX = 'ap';
const CALLBACK_RE = /^ap:([a-f0-9]+):(y|n)$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 危险 bash 命令模式（命中即询问） */
const DANGEROUS_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\brm\s+(?:[^\s;&|]+\s+)*?(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--(?:recursive|force))\b/,
    reason: '递归/强制删除（rm -r/-f）',
  },
  { re: /\b(sudo|doas|pkexec|su)\b/, reason: '提权命令' },
  { re: /\b(mkfs(?:\.[a-z0-9]+)?|fdisk|parted|wipefs|shred)\b/, reason: '磁盘/分区操作' },
  { re: /\bdd\s+[^;&|\n]*\b(if|of)=/, reason: 'dd 数据写入' },
  { re: /\b(chmod|chown|chgrp)\b/, reason: '修改权限/属主' },
  { re: /\b(systemctl|service)\s+(stop|restart|disable|mask|reboot|poweroff)\b/, reason: '服务/系统控制' },
  { re: /\b(reboot|shutdown|halt|poweroff)\b/, reason: '关机/重启' },
  { re: /\b(kill|pkill|killall)\b/, reason: '结束进程' },
  { re: /\bgit\s+push\b/, reason: 'git push' },
  { re: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+--\s+\.)/, reason: 'git 破坏性操作' },
  { re: /\b(curl|wget)\b[^|\n]*\|\s*(?:ba|z|da)?sh\b/, reason: '下载脚本并直接执行' },
  { re: /\b(npm|pnpm|yarn)\s+publish\b/, reason: '发布包' },
  { re: /\bdocker\s+(system\s+prune|rm|rmi|volume\s+rm|stop|kill)\b/, reason: 'Docker 删除/停止操作' },
  { re: /\b(crontab\s+-r|useradd|userdel|passwd)\b/, reason: '系统账户/定时任务变更' },
  { re: /\b(mount|umount)\b/, reason: '挂载/卸载文件系统' },
  { re: /\bfind\b[^;&|\n]*-delete\b/, reason: 'find -delete 批量删除' },
  { re: />\s*\/dev\/(sd|nvme|hd|vd)/, reason: '直接写入块设备' },
];

/** 文件写入/修改类工具：路径在 cwd 外或命中敏感路径时询问 */
function classifyFileMutation(
  toolName: string,
  input: unknown,
  cwd: string,
  extraWriteRoots: readonly string[] = []
): ApprovalDecision {
  if (toolName !== 'write' && toolName !== 'edit') return { action: 'allow' };
  const rawPath = isRecord(input) && typeof input.path === 'string' ? input.path : '';
  if (!rawPath) return { action: 'ask', reason: `${toolName} 未提供路径` };
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
  const base = path.basename(resolved);
  if (base === '.env' || base.startsWith('.env.')) {
    return { action: 'ask', reason: `修改环境变量文件 ${rawPath}` };
  }
  if (resolved.split(path.sep).some((part) => part === '.git' || part === 'node_modules')) {
    return { action: 'ask', reason: `修改受保护目录 ${rawPath}` };
  }
  const writeRoots = [cwd, ...extraWriteRoots.map((root) => path.resolve(root))];
  if (!writeRoots.some((root) => isInside(root, resolved))) {
    return { action: 'ask', reason: `写入允许目录之外的文件 ${rawPath}` };
  }
  return { action: 'allow' };
}

/**
 * 判定一次工具调用是否需要用户确认。
 * 纯函数，便于单测；任何无法判定的情况按 fail-closed 走询问。
 */
export function classifyToolCall(
  toolName: string,
  input: unknown,
  mode: ApprovalMode,
  cwd: string,
  extraWriteRoots: readonly string[] = []
): ApprovalDecision {
  if (mode === 'off') return { action: 'allow' };
  if (mode === 'all') return { action: 'ask', reason: `所有工具调用（模式 all）：${toolName}` };

  if (toolName === 'bash' || toolName === 'powershell') {
    const command = isRecord(input) && typeof input.command === 'string' ? input.command : '';
    if (!command.trim()) return { action: 'ask', reason: `${toolName} 命令为空，无法判定` };
    for (const { re, reason } of DANGEROUS_COMMAND_PATTERNS) {
      if (re.test(command)) return { action: 'ask', reason };
    }
    return { action: 'allow' };
  }

  if (toolName === 'write' || toolName === 'edit') {
    return classifyFileMutation(toolName, input, cwd, extraWriteRoots);
  }

  return { action: 'allow' };
}

function formatToolPreview(toolName: string, input: unknown): string {
  if (isRecord(input) && typeof input.command === 'string' && (toolName === 'bash' || toolName === 'powershell')) {
    return truncate(input.command, 1200);
  }
  try {
    return truncate(JSON.stringify(input, null, 2) ?? String(input), 1200);
  } catch {
    return truncate(String(input), 1200);
  }
}

function buildPromptText(toolName: string, input: unknown, reason: string): string {
  return [
    '⚠️ 需要确认的工具调用',
    `工具：${toolName}`,
    `原因：${reason}`,
    '',
    formatToolPreview(toolName, input),
  ].join('\n');
}

export class ApprovalBroker {
  private readonly tg: TelegramClient;
  private readonly logger: FileLogger;
  private readonly mode: ApprovalMode;
  private readonly timeoutMs: number;
  private readonly cwd: string;
  private readonly writeRoots: readonly string[];
  private readonly events?: EventBus;
  private readonly pending = new Map<string, PendingApproval>();

  constructor(options: ApprovalBrokerOptions) {
    this.tg = options.tg;
    this.logger = options.logger;
    this.mode = options.mode;
    this.timeoutMs = Math.max(options.timeoutMs, 1000);
    this.cwd = options.cwd;
    this.writeRoots = options.writeRoots ?? [];
    this.events = options.events;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** 当前待确认请求列表（Web 初始状态 / 重连展示用） */
  pendingList(): Array<{
    id: string;
    toolName: string;
    reason: string;
    preview: string;
    chatId: number;
    expiresAt: number;
  }> {
    return [...this.pending.values()].map((p) => ({
      id: p.id,
      toolName: p.toolName,
      reason: p.reason,
      preview: p.promptText,
      chatId: p.chatId,
      expiresAt: p.expiresAt,
    }));
  }

  /** 从 Web 等渠道直接决议（返回是否命中待处理请求） */
  resolve(id: string, approved: boolean, source = 'web'): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    const decisionText = approved ? '✅ 已允许' : '❌ 已拒绝';
    this.finish(id, approved, decisionText, source);
    return true;
  }

  evaluate(toolName: string, input: unknown): ApprovalDecision {
    return classifyToolCall(toolName, input, this.mode, this.cwd, this.writeRoots);
  }

  async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    const chatId = req.chatId;
    if (chatId === null || chatId === undefined) {
      this.logger.log('WARN', 'APPROVAL_AUTO_DENIED', {
        toolName: req.toolName,
        reason: 'no_active_chat',
      });
      return { approved: false, reason: '没有活跃聊天上下文，自动拒绝' };
    }

    const id = crypto.randomBytes(4).toString('hex');
    const approveData = `${CALLBACK_PREFIX}:${id}:y`;
    const denyData = `${CALLBACK_PREFIX}:${id}:n`;
    const promptText = buildPromptText(req.toolName, req.input, req.reason);
    const messageText = `${promptText}\n\n请选择是否允许（${Math.round(this.timeoutMs / 1000)}s 后自动拒绝）`;
    const expiresAt = Date.now() + this.timeoutMs;

    return new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.finish(id, false, '⏱ 超时，已自动拒绝', 'timeout');
      }, this.timeoutMs);
      this.pending.set(id, {
        id,
        chatId,
        messageId: null,
        toolName: req.toolName,
        reason: req.reason,
        promptText,
        expiresAt,
        timer,
        resolve,
        decided: false,
      });

      this.logger.log('INFO', 'APPROVAL_REQUESTED', {
        id,
        chatId,
        toolName: req.toolName,
        reason: req.reason,
        messageId: null,
      });

      // 先广播到 Web，再异步发送 TG 键盘消息：TG 不可用时审批仍在 Web 端等待并可用
      this.events?.emit({
        type: 'approval_requested',
        approval: {
          id,
          toolName: req.toolName,
          reason: req.reason,
          preview: promptText,
          chatId,
          expiresAt,
        },
      });

      void this.tg
        .sendMessageWithKeyboard(chatId, messageText, {
          inline_keyboard: [
            [
              { text: '✅ 允许', callback_data: approveData },
              { text: '❌ 拒绝', callback_data: denyData },
            ],
          ],
        })
        .then((messageId) => {
          if (messageId === null) {
            this.logger.log('WARN', 'APPROVAL_TG_PROMPT_FAILED', {
              id,
              toolName: req.toolName,
              reason: 'send_failed',
            });
            return;
          }
          const current = this.pending.get(id);
          if (current) {
            current.messageId = messageId;
            this.logger.log('INFO', 'APPROVAL_TG_PROMPT_SENT', { id, messageId });
          } else {
            // 已通过 Web 或超时决议：清理可能残留的 TG inline 按钮
            void this.tg.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] });
          }
        })
        .catch((err) => {
          this.logger.log('WARN', 'APPROVAL_TG_PROMPT_FAILED', {
            id,
            toolName: req.toolName,
            reason: 'send_error',
            error: (err as Error).message,
          });
        });
    });
  }

  /** 处理 TG callback_query（inline 按钮点击） */
  async handleCallback(cb: ApprovalCallback): Promise<void> {
    const m = CALLBACK_RE.exec(cb.data);
    if (!m) {
      await this.tg.answerCallbackQuery(cb.callbackQueryId, '无效的确认请求');
      this.logger.log('WARN', 'APPROVAL_CALLBACK_INVALID', { data: cb.data, chatId: cb.chatId });
      return;
    }
    const id = m[1]!;
    const allow = m[2] === 'y';
    const pending = this.pending.get(id);
    if (!pending) {
      await this.tg.answerCallbackQuery(cb.callbackQueryId, '该确认已过期或已处理');
      return;
    }
    if (pending.chatId !== cb.chatId) {
      await this.tg.answerCallbackQuery(cb.callbackQueryId, '无权操作该确认请求');
      this.logger.log('WARN', 'APPROVAL_CALLBACK_UNAUTHORIZED', {
        id,
        fromChatId: cb.chatId,
        expectedChatId: pending.chatId,
      });
      return;
    }
    await this.tg.answerCallbackQuery(cb.callbackQueryId, allow ? '✅ 已允许' : '❌ 已拒绝');
    this.finish(id, allow, allow ? '✅ 已允许' : '❌ 已拒绝', 'user');
  }

  /** 拒绝所有待确认请求（/stop、进程关闭等） */
  cancelAll(reason: string): void {
    for (const id of [...this.pending.keys()]) {
      this.finish(id, false, `❌ 已取消：${reason}`, 'cancelled');
    }
  }

  dispose(): void {
    this.cancelAll('服务关闭');
  }

  private finish(id: string, approved: boolean, decisionText: string, source: string): void {
    const pending = this.pending.get(id);
    if (!pending || pending.decided) return;
    pending.decided = true;
    clearTimeout(pending.timer);
    this.pending.delete(id);

    const finalText = `${pending.promptText}\n\n${decisionText}`;
    if (pending.messageId !== null) {
      const messageId = pending.messageId;
      void (async () => {
        try {
          await this.tg.editMessageText(pending.chatId, messageId, finalText, null);
          await this.tg.editMessageReplyMarkup(pending.chatId, messageId, {
            inline_keyboard: [],
          });
        } catch (err) {
          this.logger.log('WARN', 'APPROVAL_UI_UPDATE_FAILED', {
            id,
            error: (err as Error).message,
          });
        }
      })();
    }

    this.logger.log('INFO', 'APPROVAL_DECIDED', {
      id,
      chatId: pending.chatId,
      toolName: pending.toolName,
      approved,
      source,
    });

    const reason = approved ? undefined : decisionText.replace(/^[^\s]+\s/, '');
    this.events?.emit({
      type: 'approval_decided',
      id,
      approved,
      source,
      reason,
    });
    pending.resolve({ approved, reason });
  }
}
