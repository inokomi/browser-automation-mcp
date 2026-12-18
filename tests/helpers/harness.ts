import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { pino } from 'pino';
import { createApp, type App } from '../../src/app.js';
import { deepMerge, loadConfig, type ConfigInput } from '../../src/config/index.js';
import { createMcpServer } from '../../src/server.js';

export interface Harness {
  app: App;
  client: Client;
  dir: string;
  /** Call a tool; returns structuredContent plus the raw result. */
  call(name: string, args?: Record<string, unknown>): Promise<{ data: Record<string, any>; isError: boolean; raw: any }>;
  /** Call a tool and fail the test if it errored. */
  ok(name: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  config?: ConfigInput;
  /** Protocol era the client negotiates. */
  era?: 'legacy' | 'modern';
  /** Client elicitation behavior: undefined = client has no elicitation capability. */
  elicit?: (message: string) => { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> };
}

/**
 * Full in-process stack: real config validation, real Playwright Chromium, the
 * production serveStdio entry over an in-memory transport, and an MCP client.
 */
export async function createHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'bmcp-test-'));
  await mkdir(path.join(dir, 'uploads'), { recursive: true });
  const base: ConfigInput = {
    browser: { headless: true },
    logging: { file: false, stderr: false, level: 'silent' },
    paths: {
      screenshotDir: path.join(dir, 'screenshots'),
      downloadDir: path.join(dir, 'downloads'),
      authStorageDir: path.join(dir, 'auth'),
      userDataDir: path.join(dir, 'profiles'),
      uploadDirs: [path.join(dir, 'uploads')],
      logDir: path.join(dir, 'logs'),
    },
    timeouts: { defaultMs: 5_000, navigationMs: 15_000 },
    // The fixture site runs on 127.0.0.1, so tests opt in to loopback access.
    permissions: { domains: { allowLocalhost: true, resolveDns: false } },
  };
  const config = loadConfig({ env: {}, overrides: deepMerge(base as any, (opts.config ?? {}) as any) as ConfigInput, baseDir: dir });
  const app = await createApp(config, { logger: pino({ level: 'silent' }) });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createMcpServer(app), { transport: serverSide });

  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    {
      ...(opts.elicit ? { capabilities: { elicitation: { form: {} } } } : {}),
      ...(opts.era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
      logger: {},
    } as any,
  );
  if (opts.elicit) {
    const elicit = opts.elicit;
    client.setRequestHandler('elicitation/create', async (req: any) => elicit(req.params.message) as any);
  }
  await client.connect(clientSide);

  const call: Harness['call'] = async (name, args = {}) => {
    const raw: any = await client.callTool({ name, arguments: args });
    return { data: (raw.structuredContent ?? {}) as Record<string, any>, isError: Boolean(raw.isError), raw };
  };

  return {
    app,
    client,
    dir,
    call,
    async ok(name, args) {
      const r = await call(name, args);
      if (r.isError) throw new Error(`${name} failed: ${r.raw.content?.[0]?.text}`);
      return r.data;
    },
    async close() {
      await client.close().catch(() => undefined);
      await handle.close().catch(() => undefined);
      await app.shutdown('test');
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    },
  };
}
