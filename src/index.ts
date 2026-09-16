import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type Config } from './config.js';
import { FileLogger } from './logger.js';
import { StateStore } from './state.js';
import { TelegramClient } from './tg.js';
import { AgentBridge } from './agent.js';
import { TelegramDaemon } from './daemon.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// 单例守护：pidfile 探活，防止双实例并发写同一会话 JSONL
// ---------------------------------------------------------------------------
function acquirePidFile(pidFile: string): boolean {
  try {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf-8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          return false; // 已有存活实例
        } catch {
          /* ESRCH：陈旧 pidfile，允许覆盖 */
        }
      }
    }
    fs.writeFileSync(pidFile, String(process.pid), 'utf-8');
    return true;
  } catch {
    return true; // 拿不到锁就尽力运行（Telegram 409 仍会兜底）
  }
}

function releasePidFile(pidFile: string): void {
  try {
    fs.unlinkSync(pidFile);
  } catch {
    /* ignore */
  }
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig(projectRoot);
  } catch (err) {
    console.error(`❌ ${(err as Error).message}`);
    process.exit(1);
  }

  const logger = new FileLogger(config.logDir, config.logRetentionDays);

  if (!acquirePidFile(config.pidFile)) {
    logger.log('FATAL', 'DUPLICATE_INSTANCE', { pidFile: config.pidFile });
    console.error('❌ telepi 已在运行（pidfile 探活到存活进程），拒绝启动第二个实例。');
    process.exit(1);
  }

  const state = new StateStore(config.stateFile);
  const tg = new TelegramClient(config.botToken, logger);
  const bridge = new AgentBridge(logger);

  // -------------------------------------------------------------------------
  // 崩溃/退出处理：幂等 + 强制超时
  // -------------------------------------------------------------------------
  let shuttingDown = false;
  const shutdown = (code: number, reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log('INFO', 'SHUTDOWN', { reason, code });

    // 兜底：异步清理卡住时强制退出
    const forceTimer = setTimeout(() => {
      releasePidFile(config.pidFile);
      process.exit(code);
    }, 5000);
    forceTimer.unref?.();

    try {
      state.save(); // 崩溃前最后落盘 offset
    } catch (err) {
      logger.log('ERROR', 'EMERGENCY_STATE_SAVE_FAILED', { error: (err as Error).message });
    }

    void (async () => {
      try {
        await bridge.dispose();
      } catch (err) {
        logger.log('WARN', 'DISPOSE_FAILED', { error: (err as Error).message });
      }
      releasePidFile(config.pidFile);
      process.exit(code);
    })();
  };

  process.on('SIGINT', () => shutdown(0, 'SIGINT'));
  process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
  process.on('uncaughtException', (err) => {
    logger.log('FATAL', 'UNCAUGHT_EXCEPTION', { error: err.message, stack: err.stack });
    shutdown(1, 'uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    logger.log('FATAL', 'UNHANDLED_REJECTION', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    shutdown(1, 'unhandledRejection');
  });

  const daemon = new TelegramDaemon({
    config,
    logger,
    state,
    tg,
    bridge,
    onFatalExit: (code, reason) => shutdown(code, reason),
  });

  await daemon.start();
}

main().catch((err) => {
  console.error(`❌ telepi 启动失败: ${(err as Error).message}`);
  process.exit(1);
});
