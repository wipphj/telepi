import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  type AgentSessionRuntime,
  type AgentSession,
  type CompactionResult,
  type ExtensionAPI,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { FileLogger } from './logger.js';
import { type SessionUsage, type UsageCarrier, sumSessionUsage } from './usage.js';
import type { ApprovalBroker } from './approval.js';
import type { ReminderScheduler } from './scheduler.js';
import { formatJobLine } from './scheduler.js';
import { matchModels } from './model-match.js';
import type { BillingMessage } from './billing.js';
import { describeJob, formatShanghaiTime } from './schedules.js';
import {
  MAX_INBOUND_IMAGES,
  TG_MAX_UPLOAD_BYTES,
  type PromptImage,
  formatBytes,
  resolveAllowedFilePath,
} from './attachments.js';
import { formatToolArgs, formatToolResult } from './session-store.js';

export interface PromptToolStart {
  id: string;
  name: string;
  summary: string;
  args?: string;
}

export interface PromptToolResult {
  id: string;
  result: string;
  isError: boolean;
}

export interface PromptSink {
  /** 模型正文增量 */
  onText(delta: string): void;
  /** 思考过程增量（如有） */
  onThinking(delta: string): void;
  /** 工具调用开始（参数已确定） */
  onToolStart?(tool: PromptToolStart): void;
  /** 工具调用结束（含返回内容与是否出错） */
  onToolResult?(tool: PromptToolResult): void;
}

export interface PromptResult {
  /** 是否被 /stop 中断（中断时 prompt 正常 resolve，不抛异常） */
  aborted: boolean;
}

export interface AgentBridgeOptions {
  /** 工作目录（send_file 相对路径以此解析） */
  cwd?: string;
  /** send_file 允许发送的目录根（默认仅 cwd） */
  allowedFileRoots?: readonly string[];
  maxSendFileBytes?: number;
  /** 把文件发送到指定 chat；由 daemon/index 注入 Telegram 实现 */
  sendFile?: (
    chatId: number,
    filePath: string,
    caption?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  /** 工具调用审批 broker；未配置时不拦截 */
  approval?: ApprovalBroker;
  /** 定时提醒调度器；未配置时不注册 schedule 工具 */
  scheduler?: ReminderScheduler;
}

export interface PromptOptions {
  images?: PromptImage[];
  /** 当前消息来源的 chat，用于 send_file 等工具回复 */
  chatId?: number;
}

export interface SessionStatus {
  sessionFile?: string;
  sessionId?: string;
  messageCount: number;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  usage?: SessionUsage;
}

/**
 * Pi Agent 会话桥接：
 * - 方案 1：专用 cwd + continueRecent → 崩溃/重启后自动续"最新那条会话"（pi -c 语义）
 * - 会话持久化完全由 SDK 负责（JSONL 自动落盘），本模块不存任何会话状态
 * - /clear = runtime.newSession()（pi 原生 /new，旧文件存档可 /resume 找回）
 * - /compress = session.compact()（pi 原生压缩）
 */
export class AgentBridge {
  private readonly logger: FileLogger;
  private runtime: AgentSessionRuntime | null = null;
  private session: AgentSession | null = null;
  private unsubscribe: (() => void) | null = null;
  private sink: PromptSink | null = null;
  /** /stop 中断标记：prompt 开始时重置，abort() 设置，prompt 结束时返回 */
  private aborted = false;
  private readonly options: AgentBridgeOptions;
  /** 当前正在处理的 prompt 所属 chat（队列串行，同一时刻只有一个） */
  private activeChatId: number | null = null;
  /** 项目工作目录（init 时确定）；切换会话时作为 cwdOverride，忽略 session header 里可能过期的 cwd */
  private cwd: string | null = null;

  constructor(logger: FileLogger, options: AgentBridgeOptions = {}) {
    this.logger = logger;
    this.options = options;
  }

  /** 当前是否有进行中的 prompt（daemon 用 /stop 判断是否需要中断） */
  get isRunning(): boolean {
    return this.sink !== null;
  }

  async init(cwd: string): Promise<void> {
    this.cwd = cwd;
    const createRuntime: CreateAgentSessionRuntimeFactory = async ({
      cwd: c,
      sessionManager,
      sessionStartEvent,
    }) => {
      const services = await createAgentSessionServices({
        cwd: c,
        resourceLoaderOptions: {
          extensionFactories: [(pi) => this.registerTools(pi)],
        },
      });
      return {
        ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
        services,
        diagnostics: services.diagnostics,
      };
    };

    this.runtime = await createAgentSessionRuntime(createRuntime, {
      cwd,
      agentDir: getAgentDir(),
      sessionManager: SessionManager.continueRecent(cwd),
    });

    for (const d of this.runtime.diagnostics ?? []) {
      this.logger.log(d.type === 'error' ? 'ERROR' : 'INFO', 'AGENT_RUNTIME_DIAGNOSTIC', {
        type: d.type,
        message: d.message,
      });
    }

    await this.bindSession();
  }

  get sessionFile(): string | undefined {
    return this.session?.sessionFile;
  }

  get sessionId(): string | undefined {
    return this.session?.sessionId;
  }

  /** 注入 telepi 自定义工具与工具调用门控（inline extension，随 SDK 会话加载） */
  private registerTools(pi: ExtensionAPI): void {
    pi.on('tool_call', async (event) => {
      const broker = this.options.approval;
      if (!broker) return undefined;
      const decision = broker.evaluate(event.toolName, event.input);
      if (decision.action === 'allow') return undefined;
      const outcome = await broker.request({
        chatId: this.activeChatId,
        toolName: event.toolName,
        input: event.input,
        reason: decision.reason,
      });
      if (!outcome.approved) {
        return { block: true, reason: outcome.reason ?? '操作未获用户批准' };
      }
      return undefined;
    });

    this.registerScheduleTool(pi);

    pi.registerTool({
      name: 'send_file',
      label: 'Send File',
      description:
        '把本地文件发送给用户（通过当前聊天渠道，通常是 Telegram）。仅允许发送工作目录或 out 目录内的文件，最大 50MB。',
      promptSnippet: 'send_file: send a local file inside the workspace to the user',
      parameters: Type.Object({
        path: Type.String({ description: '相对于工作目录的路径，或允许目录内的绝对路径' }),
        caption: Type.Optional(Type.String({ description: '随文件发送的可选说明文字' })),
      }),
      execute: async (_toolCallId, params) => {
        const chatId = this.activeChatId;
        if (chatId === null) {
          return {
            content: [{ type: 'text', text: '发送失败：当前没有活跃的聊天上下文' }],
            details: {} as Record<string, unknown>,
            isError: true,
          };
        }
        if (!this.options.sendFile) {
          return {
            content: [{ type: 'text', text: '发送失败：文件发送通道未配置' }],
            details: {} as Record<string, unknown>,
            isError: true,
          };
        }
        const cwd = this.options.cwd ?? process.cwd();
        const roots = this.options.allowedFileRoots ?? [cwd];
        const resolved = resolveAllowedFilePath(
          params.path,
          roots,
          cwd,
          this.options.maxSendFileBytes ?? TG_MAX_UPLOAD_BYTES
        );
        if (!resolved.ok) {
          return {
            content: [{ type: 'text', text: `发送失败：${resolved.error}` }],
            details: {} as Record<string, unknown>,
            isError: true,
          };
        }
        const sent = await this.options.sendFile(chatId, resolved.path, params.caption);
        if (!sent.ok) {
          return {
            content: [{ type: 'text', text: `发送失败：${sent.error ?? '未知错误'}` }],
            details: { path: resolved.path },
            isError: true,
          };
        }
        this.logger.log('INFO', 'SEND_FILE_OK', {
          chatId,
          path: resolved.path,
          size: resolved.size,
        });
        return {
          content: [
            {
              type: 'text',
              text: `已发送文件 ${resolved.name}（${formatBytes(resolved.size)}）`,
            },
          ],
          details: { path: resolved.path, size: resolved.size },
        };
      },
    });
  }

  /** 注册定时提醒工具（reminder 型，到点直接发 TG，不调用模型） */
  private registerScheduleTool(pi: ExtensionAPI): void {
    if (!this.options.scheduler) return;
    pi.registerTool({
      name: 'schedule',
      label: 'Schedule Reminder',
      description:
        '创建/管理定时提醒（到点自动发送 Telegram 消息，不调用模型）。action=add 时提供 schedule 与 text；schedule 支持：cron 5 字段（如 "0 9 15 * *" 表示每月15号9点；日字段支持 L=最后一天、L-1=倒数第二天）、相对时间 "+10m"、具体时间 "2026-12-31 09:00"、或配合 type=interval 使用 "30m"/"2h" 表示重复间隔。取消/启停时提供 id。',
      promptSnippet: 'schedule: create/list/remove/enable/disable scheduled Telegram reminders',
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal('add'),
          Type.Literal('list'),
          Type.Literal('remove'),
          Type.Literal('enable'),
          Type.Literal('disable'),
        ]),
        type: Type.Optional(
          Type.Union([Type.Literal('once'), Type.Literal('interval'), Type.Literal('cron')])
        ),
        schedule: Type.Optional(
          Type.String({ description: 'cron 表达式 / +10m / ISO 时间 / 间隔（配合 type=interval）' })
        ),
        text: Type.Optional(Type.String({ description: '提醒内容' })),
        name: Type.Optional(Type.String({ description: '可选任务名称' })),
        id: Type.Optional(Type.String({ description: 'remove/enable/disable 的任务 id' })),
      }),
      execute: async (_toolCallId, params) => {
        const scheduler = this.options.scheduler;
        if (!scheduler) {
          return {
            content: [{ type: 'text', text: '定时提醒未启用' }],
            details: {} as Record<string, unknown>,
            isError: true,
          };
        }
        const chatId = this.activeChatId;
        if (chatId === null) {
          return {
            content: [{ type: 'text', text: '当前没有活跃聊天上下文，无法管理定时提醒' }],
            details: {} as Record<string, unknown>,
            isError: true,
          };
        }

        switch (params.action) {
          case 'add': {
            if (!params.schedule || !params.text) {
              return {
                content: [{ type: 'text', text: '创建提醒需要提供 schedule 和 text' }],
                details: {} as Record<string, unknown>,
                isError: true,
              };
            }
            const res = scheduler.addReminder({
              chatId,
              scheduleInput: params.schedule,
              type: params.type,
              text: params.text,
              name: params.name,
            });
            if (!res.ok) {
              return {
                content: [{ type: 'text', text: `创建提醒失败：${res.error}` }],
                details: {} as Record<string, unknown>,
                isError: true,
              };
            }
            const job = res.job;
            const next = job.nextRunAt !== null ? formatShanghaiTime(job.nextRunAt) : '- ';
            return {
              content: [
                {
                  type: 'text',
                  text: `已创建定时提醒 [${job.id}]：${describeJob(job)}，内容「${job.text}」，下次触发 ${next}`,
                },
              ],
              details: { id: job.id, nextRunAt: job.nextRunAt },
            };
          }
          case 'list': {
            const jobs = scheduler.list(chatId);
            const text = jobs.length
              ? `定时提醒（${jobs.length}）：\n${jobs.map(formatJobLine).join('\n')}`
              : '暂无定时提醒。';
            return {
              content: [{ type: 'text', text }],
              details: { count: jobs.length },
            };
          }
          case 'remove':
          case 'enable':
          case 'disable': {
            if (!params.id) {
              return {
                content: [{ type: 'text', text: `${params.action} 需要提供 id` }],
                details: {} as Record<string, unknown>,
                isError: true,
              };
            }
            if (params.action === 'remove') {
              const res = scheduler.remove(params.id, chatId);
              return res.ok
                ? {
                    content: [{ type: 'text', text: `已删除定时提醒 [${params.id}]` }],
                    details: { id: params.id },
                  }
                : {
                    content: [{ type: 'text', text: res.error ?? '删除失败' }],
                    details: {} as Record<string, unknown>,
                    isError: true,
                  };
            }
            const res = scheduler.setEnabled(params.id, params.action === 'enable', chatId);
            return res.ok
              ? {
                  content: [
                    {
                      type: 'text',
                      text: `${params.action === 'enable' ? '已启用' : '已停用'}定时提醒 [${params.id}]`,
                    },
                  ],
                  details: { id: params.id },
                }
              : {
                  content: [{ type: 'text', text: res.error ?? '操作失败' }],
                  details: {} as Record<string, unknown>,
                  isError: true,
                };
          }
        }
      },
    });
  }

  /** 绑定/重绑定当前 session 的事件订阅（newSession 后必须重绑） */
  private async bindSession(): Promise<void> {
    if (!this.runtime) throw new Error('AgentBridge 未初始化');
    this.unsubscribe?.();
    const session = this.runtime.session;
    await session.bindExtensions({});
    this.unsubscribe = session.subscribe((event) => {
      if (event.type === 'message_update') {
        const e = event.assistantMessageEvent;
        if (e.type === 'text_delta') {
          this.sink?.onText(e.delta);
        } else if (e.type === 'thinking_delta') {
          this.sink?.onThinking(e.delta);
        }
        return;
      }
      if (event.type === 'tool_execution_start') {
        // 嵌套工具调用（扩展内部 ctx.executeTool）不写入主会话消息，也不展示
        if (event.parentToolCallId) return;
        const { summary, args } = formatToolArgs(event.args);
        this.sink?.onToolStart?.({
          id: event.toolCallId,
          name: event.toolName,
          summary,
          ...(args ? { args } : {}),
        });
      } else if (event.type === 'tool_execution_end') {
        if (event.parentToolCallId) return;
        this.sink?.onToolResult?.({
          id: event.toolCallId,
          result: formatToolResult(event.result),
          isError: Boolean(event.isError),
        });
      }
    });
    this.session = session;
    this.logger.log('INFO', 'AGENT_SESSION_BOUND', {
      sessionFile: session.sessionFile,
      sessionId: session.sessionId,
    });
  }

  /**
   * 中断当前 prompt。SDK 原生 abort：杀 bash 进程树、中断工具调用、
   * 停止 LLM 生成，agent 以 stopReason=aborted 正常收尾，prompt 正常 resolve。
   */
  async abort(): Promise<void> {
    this.aborted = true;
    await this.session?.abort();
  }

  /** 工具调用审批 broker（/stop 时用于取消 pending） */
  cancelPendingApprovals(reason: string): void {
    this.options.approval?.cancelAll(reason);
  }

  /** 驱动一轮对话，流式增量通过 sink 推送。resolve 表示本轮完成。 */
  async prompt(text: string, sink: PromptSink, options: PromptOptions = {}): Promise<PromptResult> {
    if (!this.session) throw new Error('AgentBridge 未初始化');
    if (this.sink) throw new Error('已有进行中的 prompt');
    const prevChatId = this.activeChatId;
    if (options.chatId !== undefined) this.activeChatId = options.chatId;
    this.aborted = false;
    this.sink = sink;
    try {
      const images = options.images ?? [];
      if (images.length > MAX_INBOUND_IMAGES) {
        throw new Error(`单次最多传入 ${MAX_INBOUND_IMAGES} 张图片`);
      }
      const promptOptions =
        images.length > 0
          ? {
              images: images.map((img) => ({
                type: 'image' as const,
                data: img.data,
                mimeType: img.mimeType,
              })),
            }
          : undefined;
      await this.session.prompt(text, promptOptions);
    } finally {
      this.sink = null;
      this.activeChatId = prevChatId;
    }
    return { aborted: this.aborted };
  }

  /** pi 原生上下文压缩 */
  async compress(): Promise<CompactionResult> {
    if (!this.session) throw new Error('AgentBridge 未初始化');
    const result = await this.session.compact();
    return result;
  }

  /** pi 原生新会话（等价 CLI /new）。旧 session 文件保留为存档。 */
  async clear(): Promise<{ cancelled: boolean; newSessionFile?: string }> {
    if (!this.runtime) throw new Error('AgentBridge 未初始化');
    const res = await this.runtime.newSession();
    await this.bindSession();
    return { cancelled: res.cancelled, newSessionFile: this.session?.sessionFile };
  }

  /** 重命名当前会话（写入 session_info，pi TUI / 历史列表共用） */
  renameCurrentSession(name: string): void {
    if (!this.session) throw new Error('AgentBridge 未初始化');
    this.session.setSessionName(name);
  }

  /** 切换到指定 session JSONL 并继续（仅 telepi 进程可执行，避免并发写者） */
  async switchSession(sessionFile: string): Promise<{ cancelled: boolean; sessionFile?: string }> {
    if (!this.runtime) throw new Error('AgentBridge 未初始化');
    const res = await this.runtime.switchSession(
      sessionFile,
      this.cwd ? { cwdOverride: this.cwd } : undefined
    );
    await this.bindSession();
    return { cancelled: res.cancelled, sessionFile: this.session?.sessionFile };
  }

  /**
   * 重新读取 models.json（allowNetwork=false，仅本地），
   * 使新增/修改的自定义模型无需重启服务即可在 /model 中生效。
   * pi TUI 的 showModelsSelector 也是同样做法。
   */
  private async reloadModelCatalog(): Promise<void> {
    if (!this.session) return;
    try {
      await this.session.modelRuntime.refresh({ allowNetwork: false });
    } catch (err) {
      this.logger.log('ERROR', 'MODEL_CATALOG_REFRESH_FAILED', {
        error: (err as Error).message,
      });
    }
  }

  /** 列出已配置认证的可用模型（含自定义 provider，如 amd） */
  async listModels(): Promise<Array<{ provider: string; id: string }>> {
    if (!this.session) throw new Error('AgentBridge 未初始化');
    await this.reloadModelCatalog();
    const models = await this.session.modelRuntime.getAvailable();
    return models.map((m) => ({ provider: m.provider, id: m.id }));
  }

  /**
   * 按 provider/id 子串匹配并切换模型。
   * setModel 会持久化为默认（下次会话沿用）并按新模型能力重设思考级别。
   */
  async switchModel(query: string): Promise<
    | { ok: true; provider: string; id: string }
    | { ok: false; error: string }
  > {
    if (!this.session) throw new Error('AgentBridge 未初始化');
    await this.reloadModelCatalog();
    const models = await this.session.modelRuntime.getAvailable();
    const hits = matchModels(models, query);
    if (hits.length === 0) {
      return { ok: false, error: `没有匹配「${query}」的可用模型` };
    }
    if (hits.length > 1) {
      const names = hits.map((m) => `\`${m.provider}/${m.id}\``).join('、');
      return { ok: false, error: `「${query}」匹配到多个模型：${names}，请精确指定` };
    }
    const model = hits[0];
    if (!model) return { ok: false, error: `没有匹配「${query}」的可用模型` };
    try {
      await this.session.setModel(model);
    } catch (err) {
      return { ok: false, error: `切换失败：${(err as Error).message}` };
    }
    return { ok: true, provider: model.provider, id: model.id };
  }

  /** 当前会话状态摘要 */
  /** 当前实际生效的思考级别（模型能力裁剪后） */
  get thinkingLevel(): string | undefined {
    return this.session?.thinkingLevel ?? undefined;
  }

  /** 当前模型支持的思考级别 */
  get availableThinkingLevels(): string[] {
    return this.session?.getAvailableThinkingLevels?.() ?? [];
  }

  /** 设置思考级别（SDK 内部会按模型能力裁剪） */
  setThinkingLevel(level: 'low' | 'medium' | 'high'): void {
    if (!this.session) return;
    try {
      this.session.setThinkingLevel(level as never);
    } catch (err) {
      this.logger.log('WARN', 'THINKING_SET_FAILED', { level, error: String(err) });
    }
  }

  /** 当前会话所有带 usage 的 assistant 消息（用于 RMB 计费） */
  getBillingMessages(): BillingMessage[] {
    return this.getBillingMessagesSince(0);
  }

  /** 指定时间戳之后的新 assistant 消息（用于计算单轮费用） */
  getBillingMessagesSince(sinceMs: number): BillingMessage[] {
    if (!this.session) return [];
    const messages = (this.session.messages ?? []) as unknown as BillingMessage[];
    return messages.filter((m) => {
      if (m.role !== 'assistant' || !m.usage) return false;
      if (sinceMs > 0 && typeof m.timestamp === 'number' && m.timestamp < sinceMs) return false;
      return true;
    });
  }

  getStatus(): SessionStatus {
    if (!this.session) return { messageCount: 0 };
    const model = this.session.agent?.state?.model;
    const messages = this.session.messages ?? [];
    return {
      sessionFile: this.session.sessionFile,
      sessionId: this.session.sessionId,
      messageCount: messages.length,
      model: model ? { provider: model.provider, id: model.id } : undefined,
      thinkingLevel: this.session.thinkingLevel ?? undefined,
      usage: sumSessionUsage(messages as unknown as UsageCarrier[]),
    };
  }

  async dispose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.sink = null;
    if (this.runtime) {
      await this.runtime.dispose();
      this.runtime = null;
      this.session = null;
    }
  }
}
