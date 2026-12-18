import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions, type BrowserType, type LaunchOptions } from 'playwright';
import type { Config } from '../config/index.js';
import type { ExecutionLog } from '../logging/execution-log.js';
import type { Logger } from '../logging/logger.js';
import { BrowserMcpError } from '../utils/errors.js';

const ENGINES: Record<Config['browser']['type'], BrowserType> = { chromium, firefox, webkit };

/**
 * Owns browser processes. Ephemeral sessions share one lazily launched browser
 * (each gets an isolated BrowserContext); persistent profiles get their own
 * process via launchPersistentContext. Knows nothing about MCP.
 */
export class BrowserManager {
  private browser: Browser | undefined;
  private launching: Promise<Browser> | undefined;
  private readonly disconnectListeners = new Set<() => void>();
  private shuttingDown = false;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly execLog: ExecutionLog,
  ) {}

  get engine(): BrowserType {
    return ENGINES[this.config.browser.type];
  }

  isConnected(): boolean {
    return this.browser?.isConnected() ?? false;
  }

  version(): string | undefined {
    return this.browser?.isConnected() ? this.browser.version() : undefined;
  }

  /** Called whenever the shared browser disconnects unexpectedly (crash, killed process). */
  onDisconnected(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  launchOptions(): LaunchOptions {
    const b = this.config.browser;
    return {
      headless: b.headless,
      args: b.args,
      slowMo: b.slowMoMs || undefined,
      timeout: this.config.timeouts.navigationMs,
      ...(b.channel ? { channel: b.channel } : {}),
      ...(b.executablePath ? { executablePath: b.executablePath } : {}),
      // Leave signal handling to our own shutdown logic so contexts can be saved/closed cleanly.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    };
  }

  async getBrowser(): Promise<Browser> {
    if (this.shuttingDown) throw new BrowserMcpError('BROWSER_ERROR', 'Server is shutting down');
    if (this.browser?.isConnected()) return this.browser;
    this.launching ??= this.launch().finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  private async launch(): Promise<Browser> {
    const started = Date.now();
    const { type, headless } = this.config.browser;
    let browser: Browser;
    try {
      browser = await this.engine.launch(this.launchOptions());
    } catch (err) {
      this.logger.error({ event: 'browser_launch_failed', browser: type, err: (err as Error).message }, 'Browser launch failed');
      this.execLog.add({ kind: 'lifecycle', status: 'error', event: 'browser_launch_failed', error: { code: 'BROWSER_LAUNCH_FAILED', message: (err as Error).message.split('\n')[0]! } });
      throw new BrowserMcpError(
        'BROWSER_LAUNCH_FAILED',
        `Could not launch ${type}: ${(err as Error).message.split('\n')[0]}`,
        `Install the browser with "npx playwright install ${type}", or check browser.executablePath / browser.channel.`,
        { cause: err },
      );
    }
    this.browser = browser;
    browser.on('disconnected', () => {
      if (this.browser === browser) this.browser = undefined;
      if (this.shuttingDown) return;
      this.logger.warn({ event: 'browser_disconnected', browser: type }, 'Browser disconnected unexpectedly');
      this.execLog.add({ kind: 'lifecycle', status: 'error', event: 'browser_disconnected', details: { browser: type } });
      for (const l of this.disconnectListeners) {
        try {
          l();
        } catch (err) {
          this.logger.error({ err }, 'disconnect listener failed');
        }
      }
    });
    const details = { browser: type, headless, version: browser.version(), durationMs: Date.now() - started };
    this.logger.info({ event: 'browser_launched', ...details }, 'Browser launched');
    this.execLog.add({ kind: 'lifecycle', status: 'info', event: 'browser_launched', details });
    return browser;
  }

  async newContext(options: BrowserContextOptions): Promise<BrowserContext> {
    const browser = await this.getBrowser();
    return browser.newContext(options);
  }

  /** Launch a dedicated browser bound to an on-disk profile (cookies, storage, cache persist natively). */
  async launchPersistent(userDataDir: string, options: BrowserContextOptions): Promise<BrowserContext> {
    if (this.shuttingDown) throw new BrowserMcpError('BROWSER_ERROR', 'Server is shutting down');
    try {
      return await this.engine.launchPersistentContext(userDataDir, { ...this.launchOptions(), ...options });
    } catch (err) {
      const msg = (err as Error).message.split('\n')[0]!;
      throw new BrowserMcpError(
        'BROWSER_LAUNCH_FAILED',
        `Could not launch persistent profile: ${msg}`,
        /lock|in use|already running/i.test(msg)
          ? 'The profile directory is in use by another browser. Close it or use a different profile name.'
          : `Install the browser with "npx playwright install ${this.config.browser.type}".`,
        { cause: err },
      );
    }
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    const browser = this.browser ?? (await this.launching?.catch(() => undefined));
    this.browser = undefined;
    if (browser) {
      await browser.close().catch((err: unknown) => this.logger.warn({ err: (err as Error).message }, 'Error closing browser'));
      this.logger.info({ event: 'browser_closed' }, 'Browser closed');
    }
  }
}
