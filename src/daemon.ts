import os from 'node:os';
import type { Config } from './config.js';
import type { FileLogger } from './logger.js';
import type { StateStore } from './state.js';
import { TgConflictError, TgFatalError, truncate, type TelegramClient, type TgUpdate } from './tg.js';
import type { AgentBridge } from './agent.js';

export interface DaemonDeps {
  config: Config;
  logger: FileLogger;
  state: StateStore;
  tg: TelegramClient;
  bridge: AgentBridge;
  /** 致命错误（409 冲突 / 401 token 无效）时请求进程退出 */
  onFatalExit: (code: number, reason: string) => void;
}

const PREVIEW_MAX = 3900; // 编辑预览上限（预留 Markdown 与游标余量）
const EDIT_THROTTLE_MS = 800;
const NETWORK_RETRY_CAP_MS = 3 * 60 * 1000;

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
  private readonly queue: Array<{ chatId: number; text: string }> = [];
  private consumerRunning = false;

  constructor(deps: DaemonDeps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    const { logger, state, tg, bridge, config } = this.deps;

    state.load();
    await bridge.init(config.cwd);

    // 启动自检：token 有效性 + 记录 bot 身份 + 注册命令菜单
    try {
      const me = await tg.getMe();
      logger.log('INFO', 'TG_BOT_IDENTITY', { username: me.username ?? '(no username)', id: me.id });
      await tg.setMyCommands([
        { command: 'new', description: '开启全新会话（旧会话存档）' },
        { command: 'compress', description: '手动压缩上下文（自动压缩默认已开启）' },
        { command: 'model', description: '查看/切换模型（如 /model amd）' },
        { command: 'status', description: '查看会话状态与系统负载' },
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

    await this.pollLoop();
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
      const text = (msg.text ?? '').trim();
      if (!text) {
        // 图片等无文本消息：确认即可
        state.update(nextOffset);
        return;
      }
      if (text === '/stop') {
        // /stop 即时处理：中断当前 agent，不进入串行队列
        await this.handleStop(chatId);
      } else {
        // 普通消息与其他命令入队串行处理（不阻塞轮询，agent 跑时也能收到新消息）
        this.queue.push({ chatId, text });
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
    // fire-and-forget：abort 内部会 waitForIdle 等 agent 收尾，不能阻塞轮询
    bridge.abort().catch((err) => {
      logger.log('ERROR', 'AGENT_ABORT_FAILED', { error: (err as Error).message });
    });
    await tg.sendLongText(chatId, '⏹ 正在中断当前任务...');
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
        const { chatId, text } = this.queue.shift()!;
        if (text.startsWith('/')) {
          await this.handleCommand(chatId, text);
        } else {
          await this.handlePrompt(chatId, text);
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

  private async handleCommand(chatId: number, cmd: string): Promise<void> {
    const { logger, tg, bridge } = this.deps;
    const [verb] = cmd.split(/\s+/);
    switch (verb) {
      case '/new':
      case '/clear': // 兼容别名
        {
        const res = await bridge.clear();
        if (res.cancelled) {
          await tg.sendLongText(chatId, '⚠️ 清除被取消。');
        } else {
          logger.log('INFO', 'SESSION_CLEARED', { chatId, newSessionFile: res.newSessionFile });
          await tg.sendLongText(
            chatId,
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
          await tg.sendLongText(
            chatId,
            `🗜️ **上下文压缩完成**\n\n摘要：${res.summary || '(无摘要)'}\n\ntokens: \`${res.tokensBefore}\` → \`${res.estimatedTokensAfter ?? '?'}\``
          );
        } catch (err) {
          logger.log('ERROR', 'SESSION_COMPRESS_FAILED', { chatId, error: (err as Error).message });
          await tg.sendLongText(chatId, `⚠️ 压缩失败：${(err as Error).message}`);
        }
        break;
      }
      case '/model': {
        const arg = cmd.slice('/model'.length).trim();
        if (!arg) {
          try {
            const models = await bridge.listModels();
            if (models.length === 0) {
              await tg.sendLongText(chatId, '🤖 当前没有可用模型（可能都未配置认证）。');
              break;
            }
            const list = models
              .map((m) => `- \`${m.provider}/${m.id}\``)
              .join('\n');
            await tg.sendLongText(
              chatId,
              `🤖 **可用模型**（${models.length} 个，均已配置认证）：\n\n${list}\n\n回复 \`/model <名称>\` 切换（支持部分匹配，如 \`/model amd\` 或 \`/model DeepSeek-V4-Flash\`）`,
            );
          } catch (err) {
            logger.log('ERROR', 'MODEL_LIST_FAILED', { error: (err as Error).message });
            await tg.sendLongText(chatId, `⚠️ 获取模型列表失败：${(err as Error).message}`);
          }
          break;
        }
        const res = await bridge.switchModel(arg);
        if (!res.ok) {
          await tg.sendLongText(chatId, `⚠️ ${res.error}`);
          break;
        }
        logger.log('INFO', 'MODEL_SWITCHED', { chatId, provider: res.provider, id: res.id });
        await tg.sendLongText(
          chatId,
          `✅ 已切换到 \`${res.provider}/${res.id}\`\n\n下次新会话默认沿用；思考级别已按新模型能力自动校准。`,
        );
        break;
      }
      case '/status': {
        const info = bridge.getStatus();
        const sys = getSystemLoad();
        await tg.sendLongText(
          chatId,
          [
            '📊 **/status**',
            '',
            '**会话**',
            `- 文件：\`${info.sessionFile ?? '(未绑定)'}\``,
            `- 会话 ID：\`${info.sessionId ?? '-'}\``,
            `- 消息数：${info.messageCount}`,
            `- 模型：${info.model ? `${info.model.provider}/${info.model.id}` : '-'}`,
            `- 思考级别：${info.thinkingLevel ?? '-'}`,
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
        await tg.sendLongText(
          chatId,
          `📄 当前会话文件：\n\`${bridge.sessionFile ?? '(none)'}\`\n\n会话 ID：\`${bridge.sessionId ?? '(none)'}\``
        );
        break;
      }
      default:
        await tg.sendLongText(chatId, `未知指令：${cmd}\n\n可用指令：/new  /compress  /model  /status  /session  /stop`);
    }
  }

  private async handlePrompt(chatId: number, text: string): Promise<void> {
    const { logger, tg, bridge } = this.deps;

    logger.log('INFO', 'AGENT_PROCESSING_START', { chatId, promptLength: text.length });

    const initialMsgId = await tg.sendMessage(chatId, '⏳ 思考中...', null);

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

    const sink = {
      onText: (delta: string) => {
        textBuf += delta;
        updatePreview();
      },
      onThinking: (delta: string) => {
        thinkingBuf += delta;
        updatePreview();
      },
    };

    try {
      const result = await bridge.prompt(text, sink);
      if (result.aborted) {
        // /stop 中断：不发送半截结果，预览编辑为中断提示
        logger.log('INFO', 'AGENT_ABORTED', { chatId });
        if (initialMsgId !== null) {
          await tg.editMessageText(chatId, initialMsgId, '⏹ 已中断', null);
        } else {
          await tg.sendLongText(chatId, '⏹ 已中断');
        }
        return;
      }
    } catch (err) {
      logger.log('ERROR', 'AGENT_PROMPT_FAILED', { chatId, error: (err as Error).message });
      await tg.sendLongText(chatId, `❌ **Agent 执行出错**：${(err as Error).message}`);
      return;
    }

    logger.log('INFO', 'AGENT_PROCESSING_SUCCESS', {
      chatId,
      responseLength: textBuf.length,
      thinkingLength: thinkingBuf.length,
    });

    // 最终回复只发正文（不含思考过程）
    const finalText = textBuf.trim() || '（完成，无文本输出）';

    if (initialMsgId !== null) {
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
  }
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
