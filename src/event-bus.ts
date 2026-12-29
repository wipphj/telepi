import type { CommandLogEntry } from './command-log.js';

export interface ApprovalRequestInfo {
  id: string;
  toolName: string;
  reason: string;
  preview: string;
  chatId: number;
  expiresAt: number;
}

export interface TurnCostInfo {
  turns: number;
  cny: number;
  exactCny: number;
  estimatedCny: number;
  peakTurns: number;
  offpeakTurns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type TelepiEvent =
  | {
      type: 'user_message';
      turnId: string;
      source: 'tg' | 'web';
      chatId: number;
      text: string;
      imageCount: number;
      timestamp: number;
    }
  | {
      type: 'delta';
      turnId: string;
      kind: 'text' | 'thinking';
      delta: string;
    }
  | {
      type: 'tool_start';
      turnId: string;
      id: string;
      name: string;
      summary: string;
      args?: string;
      timestamp: number;
    }
  | {
      type: 'tool_result';
      turnId: string;
      id: string;
      result: string;
      isError: boolean;
      timestamp: number;
    }
  | {
      type: 'turn_finished';
      turnId: string;
      source: 'tg' | 'web';
      chatId: number;
      text: string;
      thinking: string;
      aborted: boolean;
      error?: string;
      footer?: string;
      cost?: TurnCostInfo;
      timestamp: number;
    }
  | {
      type: 'session_changed';
      reason: 'init' | 'new' | 'switch' | 'rename' | 'delete';
      sessionFile?: string;
      sessionId?: string;
    }
  | { type: 'approval_requested'; approval: ApprovalRequestInfo }
  | {
      type: 'approval_decided';
      id: string;
      approved: boolean;
      source: string;
      reason?: string;
    }
  | { type: 'schedule_changed' }
  | { type: 'command_executed'; entry: CommandLogEntry };

export type TelepiEventListener = (event: TelepiEvent) => void;

/** 进程内轻量事件总线：daemon / approval 发布，Web SSE 广播 */
export class EventBus {
  private readonly listeners = new Set<TelepiEventListener>();

  on(listener: TelepiEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: TelepiEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        /* 单个订阅者异常不影响发布者 */
      }
    }
  }
}
