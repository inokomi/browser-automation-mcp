import { BrowserManager } from './browser/browser-manager.js';
import { SessionManager } from './browser/session-manager.js';
import type { Config } from './config/index.js';
import { ExecutionLog } from './logging/execution-log.js';
import { createLogger, type Logger } from './logging/logger.js';
import type { Resolver } from './security/domain-validator.js';
import { PermissionManager } from './security/permission-manager.js';
import type { CoreServices } from './tools/registry.js';
import { ensureDir } from './utils/fs.js';

export interface App extends CoreServices {
  /** Close every session and browser, then flush logs. Idempotent. */
  shutdown(reason?: string): Promise<void>;
}

export interface CreateAppOptions {
  /** Use an existing logger instead of creating one from config (tests). */
  logger?: Logger;
  /** DNS resolver override (tests). */
  resolver?: Resolver;
}

/**
 * Build the browser automation core. Nothing here depends on MCP or a transport,
 * so the same services can back stdio today and other transports later.
 */
export async function createApp(config: Config, opts: CreateAppOptions = {}): Promise<App> {
  const handle = opts.logger ? undefined : await createLogger(config);
  const logger = opts.logger ?? handle!.logger;
  const execLog = new ExecutionLog(config.logging.recentEntries);
  const permissions = new PermissionManager(config.permissions, opts.resolver);
  const browsers = new BrowserManager(config, logger, execLog);
  const sessions = new SessionManager(config, browsers, permissions, logger, execLog);

  await Promise.all([ensureDir(config.paths.screenshotDir), ensureDir(config.paths.authStorageDir)]);
  sessions.startIdleSweeper();

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (reason = 'shutdown') =>
    (shutdownPromise ??= (async () => {
      logger.info({ event: 'server_shutdown', reason }, 'Shutting down');
      await sessions.closeAll('shutdown');
      await browsers.close();
      execLog.add({ kind: 'lifecycle', status: 'info', event: 'server_shutdown', details: { reason } });
      await handle?.close();
    })());

  return { config, browsers, sessions, permissions, logger, execLog, startedAt: new Date(), shutdown };
}
