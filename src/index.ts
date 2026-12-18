#!/usr/bin/env node
import { existsSync } from 'node:fs';
import path from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createApp } from './app.js';
import { ConfigError, PROJECT_ROOT, loadConfig } from './config/index.js';
import { createMcpServer } from './server.js';

// IMPORTANT: stdout carries the MCP protocol. Everything else goes to stderr.

async function main(): Promise<void> {
  // Optional .env next to the package (Node's built-in loader writes nothing to stdout).
  // Variables already present in the environment (e.g. from the MCP client config) win.
  const envFile = path.join(PROJECT_ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const config = loadConfig();
  const app = await createApp(config);
  const { logger } = app;

  logger.info(
    {
      event: 'server_start',
      browser: config.browser.type,
      headless: config.browser.headless,
      configFile: config.configFile,
      readOnly: config.permissions.readOnly,
      allowedDomains: config.permissions.domains.allowedDomains.length,
    },
    'Browser automation MCP server starting (stdio)',
  );

  let exiting = false;
  const exit = async (reason: string, code = 0) => {
    if (exiting) return;
    exiting = true;
    const force = setTimeout(() => process.exit(code), 10_000);
    force.unref();
    try {
      await handle.close().catch(() => undefined);
      await app.shutdown(reason);
    } finally {
      process.exit(code);
    }
  };

  const handle = serveStdio(() => createMcpServer(app), {
    onerror: (err) => logger.error({ event: 'transport_error', err: err.message }, 'MCP transport error'),
  });

  // The client closing stdin (or exiting) ends the connection: release browsers promptly.
  process.stdin.on('end', () => void exit('client_disconnected'));
  process.stdin.on('close', () => void exit('client_disconnected'));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => void exit(sig));

  // A failing browser operation must never take the server down.
  process.on('unhandledRejection', (reason) => {
    logger.error({ event: 'unhandled_rejection', err: reason instanceof Error ? reason.message : String(reason) }, 'Unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.error({ event: 'uncaught_exception', err: err.message, stack: err.stack }, 'Uncaught exception');
  });
}

main().catch((err: unknown) => {
  const message = err instanceof ConfigError ? err.message : `Fatal startup error: ${(err as Error)?.stack ?? String(err)}`;
  process.stderr.write(`[browser-automation-mcp] ${message}\n`);
  process.exit(1);
});
