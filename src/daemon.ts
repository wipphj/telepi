import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './config.js';
import type { FileLogger } from './logger.js';
import type { StateStore } from './state.js';
import { TgConflictError, TgFatalError, truncate, type TelegramClient, type TgUpdate } from './tg.js';
import type { AgentBridge, PromptSink } from './agent.js';
import type { InboundProcessor } from './inbound.js';
import type { ApprovalBroker } from './approval.js';
import type { ReminderScheduler } from './scheduler.js';
import { formatJobLine } from './scheduler.js';
import { formatShanghaiTime } from './schedules.js';
import type { DailyUsageStore } from './daily-usage.js';
import {
  formatCny,
  formatCostFooter,
  summarizeCost,
  type BillingMessage,
  type DayCost,
} from './billing.js';
import {
  extractAttachmentRefs,
  type InboundAttachmentRef,
  type PromptImage,
} from './attachments.js';
import { classifyThinking } from './thinking.js';
import type { EventBus, TurnCostInfo } from './event-bus.js';
import { appendCommandEntry, type CommandLogEntry } from './command-log.js';

export interface DaemonDeps {
  config: Config;
  logger: FileLogger;
  state: StateStore;
  tg: TelegramClient;
  bridge: AgentBridge;
  inbound: InboundProcessor;
  approvals: ApprovalBroker;
  scheduler: ReminderScheduler;
  dailyUsage: DailyUsageStore;
  /** 可选事件总线：供 Web 渠道订阅流式事件 */
  events?: EventBus;
  /** 致命错误（409 冲突 / 401 token 无效）时请求进程退出 */
  onFatalExit: (code: number, reason: string) => void;
}

const PREVIEW_MAX = 3900; // 编辑预览上限（预留 Markdown 与游标余量）
const EDIT_THROTTLE_MS = 800;
const NETWORK_RETRY_CAP_MS = 3 * 60 * 1000;
const MEDIA_GROUP_DEBOUNCE_MS = 800;

interface QueueItem {
  chatId: number;
  text: string;
  attachments?: InboundAttachmentRef[];
  /** Web 渠道直接传入的图片（无需再向 Telegram 下载） */
  images?: PromptImage[];
  source: 'tg' | 'web';
}

interface MediaGroupBuffer {
  chatId: number;
  text: string;
  attachments: InboundAttachmentRef[];
  timer: NodeJS.Timeout;
}

function isNetworkError(err: unknown): boolean {
  const e = err as Error;
  return (
    e.name === 'TimeoutError' ||
    e.name === 'AbortError' ||
    e.message.includes('fetch failed') ||
    e.message.includes('ECONNRESET') ||
    e.message.includes('ETIMEDOUT')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 长轮询守护引擎：
 * - 串行处理每批 update（天然避免 offset 竞态）
 * - 批处理完成后统一落盘 offset
 * - 网络错误指数退避（cap 3 分钟）；409/401 致命退出
 */
export class TelegramDaemon {
  private readonly deps: DaemonDeps;
  private stopping = false;
  /** 待处理消息队列（FIFO，单用户串行；/stop 不进队列，即时处理） */
  private readonly queue: QueueItem[] = [];
  private consumerRunning = false;
  /** TG 相册（media_group）合并缓冲，避免一组图片触发多次 prompt */
  private readonly mediaGroups = new Map<string, MediaGroupBuffer>();

  constructor(deps: DaemonDeps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    await this.init();
    await this.run();
  }

  /** 初始化：加载 state、绑定 agent 会话、校对当天费用、Telegram 自检与命令菜单 */
  async init(): Promise<void> {
    const { logger, state, tg, bridge, config } = this.deps;

    state.load();
    await bridge.init(config.cwd);
    try {
      const sessionDir = bridge.sessionFile ? path.dirname(bridge.sessionFile) : undefined;
      if (sessionDir) this.deps.dailyUsage.reconcileTodayFromSessionDir(sessionDir);
      else this.deps.dailyUsage.load();
    } catch (err) {
      logger.log('WARN', 'USAGE_RECONCILE_FAILED', { error: (err as Error).message });
    }

    // 启动自检：token 有效性 + 记录 bot 身份 + 注册命令菜单
    try {
      const me = await tg.getMe();
      logger.log('INFO', 'TG_BOT_IDENTITY', { username: me.username ?? '(no username)', id: me.id });
      await tg.setMyCommands([
        { command: 'new', description: '开启全新会话（旧会话存档）' },
        { command: 'compress', description: '手动压缩上下文（自动压缩默认已开启）' },
        { command: 'model', description: '查看/切换模型（如 /model amd）' },
        { command: 'status', description: '查看会话状态与系统负载' },
        { command: 'schedule', description: '查看/管理定时提醒（list/cancel/enable/disable）' },
        { command: 'stop', description: '中断当前任务' },
      ]);
    } catch (err) {
      if (err instanceof TgFatalError) {
        logger.log('FATAL', 'TG_AUTH_FAILED', { error: (err as Error).message });
        this.deps.onFatalExit(1, 'TG_AUTH_FAILED');
        return;
      }
      logger.log('ERROR', 'TG_GETME_FAILED', { error: (err as Error).message });
    }

    logger.log('INFO', 'DAEMON_STARTED', {
      initialOffset: state.get(),
      sessionFile: bridge.sessionFile,
      pollTimeoutSec: config.pollTimeoutSec,
      allowedChats: config.allowedChatIds.size,
    });
    this.deps.events?.emit({
      type: 'session_changed',
      reason: 'init',
      sessionFile: bridge.sessionFile,
      sessionId: bridge.sessionId,
    });
  }

  /** 运行 Telegram 长轮询循环（阻塞直到停止） */
  async run(): Promise<void> {
    await this.pollLoop();
  }

  /**
   * 从 Web 渠道投递 prompt 到统一串行队列（与 TG 共用同一队列和同一 active session）。
   * 执行结果通过 EventBus / SSE 广播；chatId 使用允许列表里的首个 chat，审批/定时任务仍发到该 TG chat。
   */
  enqueueWebPrompt(
    text: string,
    options: { images?: PromptImage[] } = {}
  ): { ok: true } | { ok: false; error: string } {
    const chatId = [...this.deps.config.allowedChatIds][0];
    if (chatId === undefined) return { ok: false, error: '未配置允许的 chat id' };
    const prompt = text.trim();
    const images = options.images ?? [];
    if (!prompt && images.length === 0) return { ok: false, error: 'prompt 不能为空' };
    this.queue.push({
      chatId,
      text: prompt,
      images: images.length > 0 ? images : undefined,
      source: 'web',
    });
    void this.ensureConsumer();
    return { ok: true };
  }

  /** 中断当前任务（Web /stop 用）；返回是否有任务在运行 */
  requestStop(): boolean {
    const { logger, bridge } = this.deps;
    if (!bridge.isRunning) return false;
    logger.log('INFO', 'AGENT_ABORT_REQUESTED', { source: 'web' });
    this.deps.approvals.cancelAll('任务已中断');
    bridge.abort().catch((err) => {
      logger.log('ERROR', 'AGENT_ABORT_FAILED', { error: (err as Error).message });
    });
    return true;
  }

  private async pollLoop(): Promise<void> {
    const { logger, state, tg, config } = this.deps;
    let consecutiveNetworkFailures = 0;

    while (!this.stopping) {
      try {
        const updates = await tg.getUpdates(state.get(), config.pollTimeoutSec);
        if (updates.length > 0) {
          if (consecutiveNetworkFailures > 0) {
            logger.log('INFO', 'POLLING_NETWORK_RECOVERED', { totalFailures: consecutiveNetworkFailures });
            consecutiveNetworkFailures = 0;
          }
          for (const u of updates) {
            await this.handleUpdate(u);
          }
          // 本批全部处理完（或已确认）后统一落盘 offset
          state.save();
        }
      } catch (err) {
        if (err instanceof TgFatalError || err instanceof TgConflictError) {
          logger.log('FATAL', 'POLLING_FATAL', { error: (err as Error).message });
          this.deps.onFatalExit(1, (err as Error).message);
          return;
        }
        if (isNetworkError(err)) {
          consecutiveNetworkFailures++;
          const delayMs =
            consecutiveNetworkFailures <= 5
              ? Math.min(2 ** consecutiveNetworkFailures * 1000, NETWORK_RETRY_CAP_MS)
              : NETWORK_RETRY_CAP_MS;
          logger.log('WARN', 'NETWORK_DISCONNECTED', {
            error: (err as Error).message,
            consecutiveFailures: consecutiveNetworkFailures,
            nextRetryInSec: Math.round(delayMs / 1000),
          });
          await sleep(delayMs);
        } else {
          logger.log('ERROR', 'POLLING_LOGIC_ERROR', {
            error: (err as Error).message,
            stack: (err as Error).stack,
          });
          await sleep(5000);
        }
      }
    }
  }

  /** 处理单条 update；出错也确认 offset（防止无限重放扣费），但记 ERROR */
  private async handleUpdate(u: TgUpdate): Promise<void> {
    const { logger, state } = this.deps;
    const nextOffset = u.update_id + 1;
    try {
      if (u.callback_query) {
        const cb = u.callback_query;
        const cbChatId = cb.message?.chat.id ?? cb.from?.id;
        if (cbChatId === undefined || !this.deps.config.allowedChatIds.has(cbChatId)) {
          logger.log('WARN', 'CHAT_DENIED', { chatId: cbChatId, updateId: u.update_id });
          state.update(nextOffset);
          return;
        }
        await this.deps.approvals.handleCallback({
          callbackQueryId: cb.id,
          data: cb.data ?? '',
          chatId: cbChatId,
        });
        state.update(nextOffset);
        return;
      }
      const msg = u.message;
      if (!msg) {
        // 非消息 update（allowed_updates 已过滤，防御性处理）
        state.update(nextOffset);
        return;
      }
      const chatId = msg.chat.id;
      if (!this.deps.config.allowedChatIds.has(chatId)) {
        logger.log('WARN', 'CHAT_DENIED', { chatId, updateId: u.update_id });
        state.update(nextOffset);
        return;
      }
      const text = (msg.text ?? msg.caption ?? '').trim();
      const attachments = extractAttachmentRefs(msg);
      if (!text && attachments.length === 0) {
        // 其他无文本消息（语音/视频/贴纸等）：确认即可
        state.update(nextOffset);
        return;
      }
      const isCommand = Boolean(msg.text?.trim().startsWith('/')) && attachments.length === 0;
      if (isCommand) {
        const command = msg.text!.trim();
        if (command === '/stop') {
          // /stop 即时处理：中断当前 agent，不进入串行队列
          await this.handleStop(chatId);
        } else {
          // 命令入队串行处理（保持与原行为一致）
          this.queue.push({ chatId, text: command, source: 'tg' });
          void this.ensureConsumer();
        }
      } else if (msg.media_group_id && attachments.length > 0) {
        // 相册：同组消息短暂合并为一条
        this.bufferMediaGroup(msg.media_group_id, {
          chatId,
          text,
          attachments,
          source: 'tg',
        });
      } else {
        // 普通消息/附件入队串行处理（不阻塞轮询，agent 跑时也能收到新消息）
        this.queue.push({ chatId, text, attachments, source: 'tg' });
        void this.ensureConsumer();
      }
      state.update(nextOffset);
    } catch (err) {
      logger.log('ERROR', 'PROCESS_MSG_FAILED', {
        updateId: u.update_id,
        error: (err as Error).message,
        stack: (err as Error).stack,
      });
      // 出错也确认，避免同一消息无限重放（重复扣费）
      state.update(nextOffset);
    }
  }

  /** /stop：中断当前进行中的 agent 任务 */
  private async handleStop(chatId: number): Promise<void> {
    const { logger, tg, bridge } = this.deps;
    if (!bridge.isRunning) {
      await tg.sendLongText(chatId, '当前没有进行中的任务。');
      return;
    }
    logger.log('INFO', 'AGENT_ABORT_REQUESTED', { chatId });
    // 先拒绝待确认的审批请求，让被阻塞的 tool_call 解除阻塞，再中断 agent
    this.deps.approvals.cancelAll('任务已中断');
    // fire-and-forget：abort 内部会 waitForIdle 等 agent 收尾，不能阻塞轮询
    bridge.abort().catch((err) => {
      logger.log('ERROR', 'AGENT_ABORT_FAILED', { error: (err as Error).message });
    });
    await tg.sendLongText(chatId, '⏹ 正在中断当前任务...');
  }

  private bufferMediaGroup(groupId: string, item: QueueItem): void {
    const key = `${item.chatId}:${groupId}`;
    const existing = this.mediaGroups.get(key);
    if (existing) {
      if (item.text && !existing.text) existing.text = item.text;
      if (item.attachments) existing.attachments.push(...item.attachments);
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => this.flushMediaGroup(key), MEDIA_GROUP_DEBOUNCE_MS);
      return;
    }
    const buffer: MediaGroupBuffer = {
      chatId: item.chatId,
      text: item.text,
      attachments: item.attachments ? [...item.attachments] : [],
      timer: setTimeout(() => this.flushMediaGroup(key), MEDIA_GROUP_DEBOUNCE_MS),
    };
    this.mediaGroups.set(key, buffer);
  }

  private flushMediaGroup(key: string): void {
    const buffer = this.mediaGroups.get(key);
    if (!buffer) return;
    this.mediaGroups.delete(key);
    this.queue.push({
      chatId: buffer.chatId,
      text: buffer.text,
      attachments: buffer.attachments.length > 0 ? buffer.attachments : undefined,
      source: 'tg',
    });
    void this.ensureConsumer();
  }

  /**
   * 串行消费队列：一条处理完再取下一条（单用户模型）。
   * 与 pollLoop 并发：轮询持续收消息，agent 跑长任务时新消息也能入队。
   */
  private async ensureConsumer(): Promise<void> {
    if (this.consumerRunning) return;
    this.consumerRunning = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        if (item.text.startsWith('/') && (!item.attachments || item.attachments.length === 0)) {
          const outputs: string[] = [];
          await this.handleCommand(item.chatId, item.text, async (output) => {
            outputs.push(output);
            await this.deps.tg.sendLongText(item.chatId, output);
          });
          this.recordCommand(item.text, outputs.join('\n\n'), 'tg');
        } else {
          await this.handlePrompt(item.chatId, item.text, item.attachments, item.images, item.source);
        }
      }
    } finally {
      this.consumerRunning = false;
      // 收尾间隙可能有新消息入队，重新启动消费（避免漏处理）
      if (this.queue.length > 0) {
        void this.ensureConsumer();
      }
    }
  }

  /** Web 渠道执行斜杠命令：不发送 Telegram，返回命令输出文本 */
  async runWebCommand(
    text: string
  ): Promise<
    { ok: true; output: string; entry: CommandLogEntry } | { ok: false; error: string }
  > {
    const chatId = [...this.deps.config.allowedChatIds][0];
    if (chatId === undefined) return { ok: false, error: '未配置允许的 chat id' };
    const cmd = text.trim();
    if (!cmd.startsWith('/')) return { ok: false, error: '不是斜杠指令' };
    const verb = cmd.split(/\s+/)[0] ?? '';
    if (verb === '/stop') {
      const wasRunning = this.requestStop();
      const output = wasRunning ? '⏹ 正在中断当前任务…' : '当前没有进行中的任务。';
      this.mirrorToTg(chatId, output, 'command:/stop');
      const entry = this.recordCommand(cmd, output, 'web');
      return { ok: true, output, entry };
    }
    const outputs: string[] = [];
    await this.handleCommand(chatId, cmd, async (output) => {
      outputs.push(output);
      // 双端同步：网页执行的指令输出异步镜像到 Telegram，失败不阻塞 Web
      this.mirrorToTg(chatId, output, `command:${verb}`);
    });
    if (verb === '/schedule') this.deps.events?.emit({ type: 'schedule_changed' });
    const output = outputs.join('\n\n');
    const entry = this.recordCommand(cmd, output, 'web');
    return { ok: true, output, entry };
  }

  /** 记录斜杠指令输出并广播，供所有 Web 客户端实时显示 + 刷新后从记录恢复 */
  private recordCommand(text: string, output: string, source: 'tg' | 'web'): CommandLogEntry {
    const entry: CommandLogEntry = {
      id: crypto.randomUUID(),
      text,
      output,
      timestamp: Date.now(),
      sessionFile: this.deps.bridge.sessionFile,
      source,
    };
    try {
      appendCommandEntry(this.deps.config.commandLogFile, entry);
    } catch (err) {
      this.deps.logger.log('WARN', 'COMMAND_LOG_APPEND_FAILED', {
        error: (err as Error).message,
      });
    }
    this.deps.events?.emit({ type: 'command_executed', entry });
    return entry;
  }

  private async handleCommand(
    chatId: number,
    cmd: string,
    reply?: (text: string) => Promise<void>
  ): Promise<void> {
    const { logger, tg, bridge } = this.deps;
    const send = reply ?? ((text: string) => tg.sendLongText(chatId, text));
    const [verb] = cmd.split(/\s+/);
    switch (verb) {
      case '/new':
      case '/clear': // 兼容别名
        {
        const res = await bridge.clear();
        if (res.cancelled) {
          await send('⚠️ 清除被取消。');
        } else {
          logger.log('INFO', 'SESSION_CLEARED', { chatId, newSessionFile: res.newSessionFile });
          this.deps.events?.emit({
            type: 'session_changed',
            reason: 'new',
            sessionFile: bridge.sessionFile,
            sessionId: bridge.sessionId,
          });
          await send(
            `🧹 **已开启全新会话**（等价 pi 的 /new）\n\n新会话文件：\n\`${res.newSessionFile ?? '(unknown)'}\`\n\n旧会话已存档，可用 \`pi -r\` 找回。`
          );
        }
        break;
      }
      case '/compress': {
        try {
          const res = await bridge.compress();
          logger.log('INFO', 'SESSION_COMPRESSED', {
            chatId,
            tokensBefore: res.tokensBefore,
            estimatedTokensAfter: res.estimatedTokensAfter ?? null,
          });
          await send(
            `🗜️ **上下文压缩完成**\n\n摘要：${res.summary || '(无摘要)'}\n\ntokens: \`${res.tokensBefore}\` → \`${res.estimatedTokensAfter ?? '?'}\``
          );
        } catch (err) {
          logger.log('ERROR', 'SESSION_COMPRESS_FAILED', { chatId, error: (err as Error).message });
          await send(`⚠️ 压缩失败：${(err as Error).message}`);
        }
        break;
      }
      case '/model': {
        const arg = cmd.slice('/model'.length).trim();
        if (!arg) {
          try {
            const models = await bridge.listModels();
            if (models.length === 0) {
              await send('🤖 当前没有可用模型（可能都未配置认证）。');
              break;
            }
            const list = models
              .map((m) => `- \`${m.provider}/${m.id}\``)
              .join('\n');
            await send(
              `🤖 **可用模型**（${models.length} 个，均已配置认证）：\n\n${list}\n\n回复 \`/model <名称>\` 切换（支持部分匹配，如 \`/model amd\` 或 \`/model DeepSeek-V4-Flash\`）`,
            );
          } catch (err) {
            logger.log('ERROR', 'MODEL_LIST_FAILED', { error: (err as Error).message });
            await send(`⚠️ 获取模型列表失败：${(err as Error).message}`);
          }
          break;
        }
        const res = await bridge.switchModel(arg);
        if (!res.ok) {
          await send(`⚠️ ${res.error}`);
          break;
        }
        logger.log('INFO', 'MODEL_SWITCHED', { chatId, provider: res.provider, id: res.id });
        await send(
          `✅ 已切换到 \`${res.provider}/${res.id}\`\n\n下次新会话默认沿用；思考级别已按新模型能力自动校准。`,
        );
        break;
      }
      case '/status': {
        const info = bridge.getStatus();
        const sys = getSystemLoad();
        const u = info.usage;
        await send(
          [
            '📊 **/status**',
            '',
            '**会话**',
            `- 文件：\`${info.sessionFile ?? '(未绑定)'}\``,
            `- 会话 ID：\`${info.sessionId ?? '-'}\``,
            `- 消息数：${info.messageCount}`,
            `- 模型：${info.model ? `${info.model.provider}/${info.model.id}` : '-'}`,
            `- Provider：${info.model?.provider ?? '-'}`,
            `- 思考级别：${info.thinkingLevel ?? '-'}`,
            '',
            '**当前会话用量**',
            `- 输入：${fmtTokens(u?.input ?? 0)}　输出：${fmtTokens(u?.output ?? 0)}`,
            `- 缓存读：${fmtTokens(u?.cacheRead ?? 0)}　缓存写：${fmtTokens(u?.cacheWrite ?? 0)}`,
            `- 缓存命中率：${fmtPct(u?.cacheHitRate ?? 0)}`,
            `- 合计：${fmtTokens(u?.totalTokens ?? 0)} tokens（${u?.turns ?? 0} 轮）`,
            `- 费用（RMB）：${formatSessionCost(bridge.getBillingMessages())}`,
            '',
            '**系统**',
            `- 进程运行：${fmtDuration(sys.uptimeSec)}`,
            `- 主机运行：${fmtDuration(sys.hostUptimeSec)}`,
            `- 负载：${sys.loadavg.join(' / ')}（1/5/15min，${sys.cpuCount} 核）`,
            `- 内存：${gb(sys.memTotal - sys.memFree)} / ${gb(sys.memTotal)} GB`,
            `- 进程 RSS：${mb(sys.rss)} MB`,
          ].join('\n')
        );
        break;
      }
      case '/session': {
        await send(
          `📄 当前会话文件：\n\`${bridge.sessionFile ?? '(none)'}\`\n\n会话 ID：\`${bridge.sessionId ?? '(none)'}\``
        );
        break;
      }
      case '/schedule': {
        const parts = cmd.split(/\s+/).slice(1);
        const sub = (parts[0] ?? 'list').toLowerCase();
        const scheduler = this.deps.scheduler;
        if (sub === 'list') {
          const jobs = scheduler.list(chatId);
          if (jobs.length === 0) {
            await send('暂无定时提醒。\n\n可通过自然语言创建，例如：「每月15号9点提醒我测量身高体重」。');
            break;
          }
          const lines = jobs.map(formatJobLine);
          await send(`⏰ **定时提醒**（${jobs.length}）：\n${lines.join('\n')}`);
          break;
        }
        if (sub === 'cancel' || sub === 'remove' || sub === 'enable' || sub === 'disable') {
          const id = (parts[1] ?? '').trim();
          if (!id) {
            await send(`用法：/schedule ${sub} <id>`);
            break;
          }
          const res =
            sub === 'cancel' || sub === 'remove'
              ? scheduler.remove(id, chatId)
              : scheduler.setEnabled(id, sub === 'enable', chatId);
          if (!res.ok) {
            await send(`⚠️ ${res.error ?? '操作失败'}`);
            break;
          }
          const job = res.job;
          if (sub === 'cancel' || sub === 'remove') {
            await send(`🗑️ 已删除定时提醒 [${id}]${job ? `：${job.text}` : ''}`);
          } else if (sub === 'enable') {
            const next =
              job?.nextRunAt != null ? `，下次 ${formatShanghaiTime(job.nextRunAt)}` : '';
            await send(`✅ 已启用定时提醒 [${id}]${next}`);
          } else {
            await send(`⏸ 已停用定时提醒 [${id}]`);
          }
          break;
        }
        await send(
          '用法：\n- `/schedule list` 查看定时提醒\n- `/schedule cancel <id>` 删除\n- `/schedule enable <id>` 启用\n- `/schedule disable <id>` 停用'
        );
        break;
      }
      default:
        await send(`未知指令：${cmd}\n\n可用指令：/new  /compress  /model  /status  /session  /schedule  /stop`);
    }
  }

  /** 网页来源的 TG 镜像发送：只尽力发送，不等待、不阻塞 Web 流程 */
  private mirrorToTg(chatId: number, text: string, context: string): void {
    if (!text) return;
    void this.deps.tg
      .sendLongText(chatId, text)
      .then((ok) => {
        if (!ok) {
          this.deps.logger.log('WARN', 'WEB_TG_MIRROR_FAILED', { context, chatId });
        }
      })
      .catch((err) => {
        this.deps.logger.log('WARN', 'WEB_TG_MIRROR_FAILED', {
          context,
          chatId,
          error: (err as Error).message,
        });
      });
  }

  private async handlePrompt(
    chatId: number,
    text: string,
    attachments?: InboundAttachmentRef[],
    externalImages?: PromptImage[],
    source: 'tg' | 'web' = 'tg'
  ): Promise<void> {
    const { logger, tg, bridge, inbound } = this.deps;
    const isWeb = source === 'web';
    let prepared: { promptText: string; images: PromptImage[]; dir?: string } | undefined;

    try {
      if (attachments && attachments.length > 0) {
        try {
          prepared = await inbound.prepare(chatId, text, attachments);
        } catch (err) {
          logger.log('ERROR', 'INBOUND_FAILED', {
            chatId,
            attachmentCount: attachments.length,
            error: (err as Error).message,
          });
          const text = `❌ 附件接收失败：${(err as Error).message}`;
          if (isWeb) this.mirrorToTg(chatId, text, 'prompt:inbound_error');
          else await tg.sendLongText(chatId, text);
          return;
        }
      }
      if (!prepared && externalImages && externalImages.length > 0) {
        prepared = { promptText: text, images: externalImages };
      }

      const promptText = prepared?.promptText ?? text;
      const images: PromptImage[] = prepared?.images ?? [];
      const turnId = crypto.randomUUID();
      const emitEvents = Boolean(this.deps.events);

      logger.log('INFO', 'AGENT_PROCESSING_START', {
        chatId,
        source,
        promptLength: promptText.length,
        images: images.length,
        attachments: attachments?.length ?? 0,
      });

      // 思考级别：THINKING_AUTO=1 时按本条消息复杂度自动选择（本地规则，无额外请求）
      let levelTag = '';
      if (this.deps.config.thinkingAuto) {
        const decision = classifyThinking(promptText, {
          previousLevel: bridge.thinkingLevel,
          available: bridge.availableThinkingLevels,
        });
        bridge.setThinkingLevel(decision.level);
        levelTag = `🧠 ${bridge.thinkingLevel ?? decision.level} · `;
        logger.log('INFO', 'THINKING_AUTO', {
          chatId,
          level: decision.level,
          applied: bridge.thinkingLevel,
          score: decision.score,
          reason: decision.reason,
          promptLength: promptText.length,
        });
      }

      // 网页来源：不等待 TG 预览消息（TG 仅做异步镜像 final），避免 TG 故障阻塞网页
      let initialMsgId: number | null = null;
      if (!isWeb) {
        initialMsgId = await tg.sendMessage(chatId, `${levelTag}⏳ 思考中...`, null);
      }

      let textBuf = '';
      let thinkingBuf = '';
      let lastEdit = 0;

      /** 节流编辑预览（编辑走串行队列，顺序安全） */
      const updatePreview = (): void => {
        if (initialMsgId === null) return;
        const now = Date.now();
        if (now - lastEdit < EDIT_THROTTLE_MS) return;
        lastEdit = now;
        const preview = thinkingBuf
          ? `🤔 ${truncate(thinkingBuf, 800)}\n\n${truncate(textBuf, PREVIEW_MAX - 900)}`
          : truncate(textBuf, PREVIEW_MAX);
        void tg.editMessageText(chatId, initialMsgId, `${preview} ▌`, null);
      };

      const sink: PromptSink = {
        onText: (delta: string) => {
          textBuf += delta;
          if (emitEvents && textBuf.length > 0) {
            this.deps.events?.emit({ type: 'delta', turnId, kind: 'text', delta });
          }
          updatePreview();
        },
        onThinking: (delta: string) => {
          thinkingBuf += delta;
          if (emitEvents && delta.length > 0) {
            this.deps.events?.emit({ type: 'delta', turnId, kind: 'thinking', delta });
          }
          updatePreview();
        },
        onToolStart: (tool) => {
          if (!emitEvents) return;
          this.deps.events?.emit({
            type: 'tool_start',
            turnId,
            id: tool.id,
            name: tool.name,
            summary: tool.summary,
            ...(tool.args ? { args: tool.args } : {}),
            timestamp: Date.now(),
          });
        },
        onToolResult: (tool) => {
          if (!emitEvents) return;
          this.deps.events?.emit({
            type: 'tool_result',
            turnId,
            id: tool.id,
            result: tool.result,
            isError: tool.isError,
            timestamp: Date.now(),
          });
        },
      };

      const promptStartMs = Date.now();
      this.deps.events?.emit({
        type: 'user_message',
        turnId,
        source,
        chatId,
        text,
        imageCount: images.length,
        timestamp: promptStartMs,
      });

      const emitFinished = (
        result: {
          text: string;
          aborted: boolean;
          error?: string;
          costInfo: { footer: string; turn: ReturnType<typeof summarizeCost> } | null;
        }
      ): void => {
        const cost = result.costInfo?.turn;
        const costInfo: TurnCostInfo | undefined = cost
          ? {
              turns: cost.turns,
              cny: cost.cny,
              exactCny: cost.exactCny,
              estimatedCny: cost.estimatedCny,
              peakTurns: cost.peakTurns,
              offpeakTurns: cost.offpeakTurns,
              input: cost.input,
              output: cost.output,
              cacheRead: cost.cacheRead,
              cacheWrite: cost.cacheWrite,
            }
          : undefined;
        this.deps.events?.emit({
          type: 'turn_finished',
          turnId,
          source,
          chatId,
          text: result.text,
          thinking: thinkingBuf,
          aborted: result.aborted,
          ...(result.error ? { error: result.error } : {}),
          ...(result.costInfo?.footer ? { footer: result.costInfo.footer } : {}),
          ...(costInfo ? { cost: costInfo } : {}),
          timestamp: Date.now(),
        });
      };

      try {
        const result = await bridge.prompt(promptText, sink, { images, chatId });
        if (result.aborted) {
          // /stop 中断：不发送半截结果，预览编辑为中断提示
          logger.log('INFO', 'AGENT_ABORTED', { chatId, source });
          const costInfo = await this.recordCostInfo(chatId, promptStartMs);
          const footer = costInfo?.footer ?? '';
          emitFinished({ text: '', aborted: true, costInfo });
          const abortedText = withCostFooter('⏹ 已中断', footer);
          if (isWeb) {
            this.mirrorToTg(chatId, abortedText, 'prompt:aborted');
          } else if (initialMsgId !== null) {
            await tg.editMessageText(chatId, initialMsgId, abortedText, null);
          } else {
            await tg.sendLongText(chatId, abortedText);
          }
          return;
        }
      } catch (err) {
        logger.log('ERROR', 'AGENT_PROMPT_FAILED', {
          chatId,
          source,
          error: (err as Error).message,
        });
        const costInfo = await this.recordCostInfo(chatId, promptStartMs);
        const footer = costInfo?.footer ?? '';
        emitFinished({
          text: '',
          aborted: false,
          error: (err as Error).message,
          costInfo,
        });
        const errorText = withCostFooter(
          `❌ **Agent 执行出错**：${(err as Error).message}`,
          footer
        );
        if (isWeb) this.mirrorToTg(chatId, errorText, 'prompt:error');
        else await tg.sendLongText(chatId, errorText);
        return;
      }

      logger.log('INFO', 'AGENT_PROCESSING_SUCCESS', {
        chatId,
        source,
        responseLength: textBuf.length,
        thinkingLength: thinkingBuf.length,
      });

      // 最终回复只发正文（不含思考过程），费用 footer 用 ----- 分隔附在末尾
      const costInfo = await this.recordCostInfo(chatId, promptStartMs);
      const footer = costInfo?.footer ?? '';
      const body = textBuf.trim() || '（完成，无文本输出）';
      const finalText = withCostFooter(body, footer);
      emitFinished({ text: body, aborted: false, costInfo });

      if (isWeb) {
        // 网页来源：最终回复异步镜像到 TG，失败不影响网页
        this.mirrorToTg(chatId, finalText, 'prompt:final');
      } else if (initialMsgId !== null) {
        if (finalText.length <= PREVIEW_MAX) {
          const ok = await tg.editMessageText(chatId, initialMsgId, finalText, 'Markdown');
          if (!ok) {
            // Markdown 解析失败兜底：纯文本重试
            await tg.editMessageText(chatId, initialMsgId, finalText, null);
          }
        } else {
          // 超长：删除预览，分片发送
          await tg.deleteMessage(chatId, initialMsgId);
          await tg.sendLongText(chatId, finalText);
        }
      } else {
        // 预览消息本身没发出去
        await tg.sendLongText(chatId, finalText);
      }
    } finally {
      await inbound.cleanup(prepared?.dir);
    }
  }

  /** 记录本轮费用并返回 footer 文案与费用汇总（用于附在回复末尾 + SSE 广播） */
  private async recordCostInfo(
    chatId: number,
    promptStartMs: number
  ): Promise<{ footer: string; turn: ReturnType<typeof summarizeCost>; day: DayCost } | null> {
    const { logger, bridge, dailyUsage } = this.deps;
    try {
      const messages = bridge.getBillingMessagesSince(promptStartMs);
      const turn = summarizeCost(messages);
      const day = dailyUsage.recordMessages(messages);
      const footer = formatCostFooter(turn, day);
      logger.log('INFO', 'COST_FOOTER', {
        chatId,
        turns: turn.turns,
        turnCny: Number(turn.cny.toFixed(6)),
        dayCny: Number(day.cny.toFixed(6)),
        estimated: turn.estimatedCny > 0,
      });
      return { footer, turn, day };
    } catch (err) {
      logger.log('WARN', 'COST_FOOTER_FAILED', { chatId, error: (err as Error).message });
      return null;
    }
  }
}

function withCostFooter(body: string, footer: string): string {
  return footer ? `${body}\n\n-----\n${footer}` : body;
}

function formatSessionCost(messages: readonly BillingMessage[]): string {
  const s = summarizeCost(messages);
  if (s.turns === 0) return formatCny(0);
  if (s.estimatedCny > 0) {
    if (s.exactCny > 0) return `${formatCny(s.cny)}（含估算 ${formatCny(s.estimatedCny)}）`;
    return `≈${formatCny(s.cny)}（估算）`;
  }
  return `${formatCny(s.cny)}（精确）`;
}

// ---------------------------------------------------------------------------
// /status 辅助：系统负载采集与格式化
// ---------------------------------------------------------------------------

interface SystemLoad {
  uptimeSec: number;
  hostUptimeSec: number;
  loadavg: string[];
  cpuCount: number;
  memTotal: number;
  memFree: number;
  rss: number;
}

function getSystemLoad(): SystemLoad {
  return {
    uptimeSec: Math.round(process.uptime()),
    hostUptimeSec: Math.round(os.uptime()),
    loadavg: os.loadavg().map((v) => v.toFixed(2)),
    cpuCount: os.cpus().length,
    memTotal: os.totalmem(),
    memFree: os.freemem(),
    rss: process.memoryUsage().rss,
  };
}

function fmtDuration(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${sec % 60}s`;
}

function gb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(2);
}

function mb(bytes: number): string {
  return (bytes / 1024 ** 2).toFixed(0);
}

/** token 数量人类可读：1234 -> 1.2k，1234567 -> 1.23M */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}
