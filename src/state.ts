import fs from 'node:fs';
import path from 'node:path';

interface PersistedState {
  updatedAt: string;
  offset: number;
}

/**
 * Telegram offset 持久化：
 * - 只增不减（update() 内部 max 守卫，杜绝旧 offset 覆盖新 offset）
 * - 原子落盘（tmp + fsync + rename + 目录 fsync），断电不产生半截 JSON
 */
export class StateStore {
  private readonly filePath: string;
  private readonly tmpPath: string;
  private offset = 0;
  private maxOffset = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.tmpPath = `${filePath}.tmp`;
  }

  /** 从磁盘恢复 offset；损坏则从 0 开始（重新拉取 Telegram 保留窗口内的 update） */
  load(): number {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const st = JSON.parse(raw) as PersistedState;
        if (Number.isInteger(st.offset) && st.offset >= 0) {
          this.offset = st.offset;
          this.maxOffset = st.offset;
        }
      }
    } catch {
      this.offset = 0;
      this.maxOffset = 0;
    }
    return this.offset;
  }

  /** 记录新 offset（只前进，不后退） */
  update(offset: number): void {
    if (offset > this.maxOffset) {
      this.maxOffset = offset;
      this.offset = offset;
    }
  }

  get(): number {
    return this.offset;
  }

  /** 原子落盘。调用方控制频率（每批 update 一次 + 崩溃/退出时一次） */
  save(): void {
    const payload = JSON.stringify({ updatedAt: new Date().toISOString(), offset: this.offset }, null, 2);
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.tmpPath, 'w');
      fs.writeFileSync(fd, payload, 'utf-8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(this.tmpPath, this.filePath);
      try {
        const dirFd = fs.openSync(path.dirname(this.filePath), 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        /* 某些文件系统不支持目录 fsync，忽略 */
      }
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      throw new Error(`state save failed: ${(err as Error).message}`);
    }
  }
}
