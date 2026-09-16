import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  type AgentSessionRuntime,
  type AgentSession,
  type CompactionResult,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import type { FileLogger } from './logger.js';

export interface PromptSink {
  /** 模型正文增量 */
  onText(delta: string): void;
  /** 思考过程增量（如有） */
  onThinking(delta: string): void;
}

export interface PromptResult {
  /** 是否被 /stop 中断（中断时 prompt 正常 resolve，不抛异常） */
  aborted: boolean;
}

export interface SessionStatus {
  sessionFile?: string;
  sessionId?: string;
  messageCount: number;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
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

  constructor(logger: FileLogger) {
    this.logger = logger;
  }

  /** 当前是否有进行中的 prompt（daemon 用 /stop 判断是否需要中断） */
  get isRunning(): boolean {
    return this.sink !== null;
  }

  async init(cwd: string): Promise<void> {
    const createRuntime: CreateAgentSessionRuntimeFactory = async ({
      cwd: c,
      sessionManager,
      sessionStartEvent,
    }) => {
      const services = await createAgentSessionServices({ cwd: c });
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

  /** 绑定/重绑定当前 session 的事件订阅（newSession 后必须重绑） */
  private async bindSession(): Promise<void> {
    if (!this.runtime) throw new Error('AgentBridge 未初始化');
    this.unsubscribe?.();
    const session = this.runtime.session;
    await session.bindExtensions({});
    this.unsubscribe = session.subscribe((event) => {
      if (event.type !== 'message_update') return;
      const e = event.assistantMessageEvent;
      if (e.type === 'text_delta') {
        this.sink?.onText(e.delta);
      } else if (e.type === 'thinking_delta') {
        this.sink?.onThinking(e.delta);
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

  /** 驱动一轮对话，流式增量通过 sink 推送。resolve 表示本轮完成。 */
  async prompt(text: string, sink: PromptSink): Promise<PromptResult> {
    if (!this.session) throw new Error('AgentBridge 未初始化');
    if (this.sink) throw new Error('已有进行中的 prompt');
    this.aborted = false;
    this.sink = sink;
    try {
      await this.session.prompt(text);
    } finally {
      this.sink = null;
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
    const raw = query.trim();
    const parts = raw
      .toLowerCase()
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    let hits: typeof models = [];
    if (parts.length >= 2) {
      // "amd/DeepSeek-V4-Flash"：前段匹配 provider，后段优先精确匹配模型 id
      const head = parts.slice(0, -1).join(' ');
      const tail = parts[parts.length - 1] ?? '';
      hits = models.filter(
        (m) => m.provider.toLowerCase().includes(head) && eq(m.id, tail),
      );
      if (hits.length === 0) {
        hits = models.filter(
          (m) => m.provider.toLowerCase().includes(head) && m.id.toLowerCase().includes(tail),
        );
      }
    } else {
      // 单段：先精确匹配模型 id，再退到 provider/id 子串
      const q = parts[0] ?? '';
      hits = models.filter((m) => eq(m.id, q));
      if (hits.length === 0) {
        hits = models.filter(
          (m) => m.provider.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
        );
      }
    }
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
  getStatus(): SessionStatus {
    if (!this.session) return { messageCount: 0 };
    const model = this.session.agent?.state?.model;
    return {
      sessionFile: this.session.sessionFile,
      sessionId: this.session.sessionId,
      messageCount: this.session.messages?.length ?? 0,
      model: model ? { provider: model.provider, id: model.id } : undefined,
      thinkingLevel: this.session.thinkingLevel ?? undefined,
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
