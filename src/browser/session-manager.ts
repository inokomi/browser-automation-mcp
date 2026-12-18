import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { BrowserContext } from 'playwright';
import type { Config } from '../config/index.js';
import type { ExecutionLog } from '../logging/execution-log.js';
import type { Logger } from '../logging/logger.js';
import type { PermissionManager } from '../security/permission-manager.js';
import type { SessionInfo } from '../types/index.js';
import { BrowserMcpError } from '../utils/errors.js';
import { assertProfileName, ensureDir } from '../utils/fs.js';
import { AuthStateStore } from './auth-store.js';
import { buildContextOptions, installSecurityRouting, type SecurityViolation } from './browser-context.js';
import type { BrowserManager } from './browser-manager.js';
import { BrowserSession } from './session.js';
import type { Tab } from './tab-manager.js';

export interface CreateSessionOptions {
  name?: string;
  /** Restore cookies/localStorage from a saved authentication profile. */
  authProfile?: string;
  /** Use an on-disk browser profile that persists everything between runs. */
  persistentProfile?: string;
  viewport?: { width: number; height: number };
}

/**
 * Creates, tracks, expires and closes browser sessions. All tools go through this
 * class to reach a browser, so limits and security routing apply uniformly.
 */
export class SessionManager {
  private readonly sessions = new Map<string, BrowserSession>();
  private pending = 0;
  private sweeper: NodeJS.Timeout | undefined;
  private shuttingDown = false;
  readonly authStore: AuthStateStore;

  constructor(
    private readonly config: Config,
    private readonly browsers: BrowserManager,
    readonly permissions: PermissionManager,
    private readonly logger: Logger,
    private readonly execLog: ExecutionLog,
  ) {
    this.authStore = new AuthStateStore(config.paths.authStorageDir);
    browsers.onDisconnected(() => {
      for (const s of [...this.sessions.values()]) {
        if (s.kind === 'ephemeral') this.forget(s, 'browser_disconnected');
      }
    });
  }

  startIdleSweeper(): void {
    const idle = this.config.sessions.idleTimeoutMs;
    if (idle <= 0 || this.sweeper) return;
    const interval = Math.max(1_000, Math.min(60_000, Math.floor(idle / 4)));
    this.sweeper = setInterval(() => void this.sweepIdle(), interval);
    this.sweeper.unref();
  }

  async sweepIdle(now = Date.now()): Promise<string[]> {
    const idle = this.config.sessions.idleTimeoutMs;
    if (idle <= 0) return [];
    const expired = [...this.sessions.values()].filter((s) => now - s.lastUsedAt.getTime() > idle);
    await Promise.all(expired.map((s) => this.close(s.id, 'idle_timeout').catch(() => undefined)));
    return expired.map((s) => s.id);
  }

  get size(): number {
    return this.sessions.size;
  }

  async create(opts: CreateSessionOptions = {}): Promise<BrowserSession> {
    if (this.shuttingDown) throw new BrowserMcpError('BROWSER_ERROR', 'Server is shutting down');
    const max = this.config.sessions.maxSessions;
    if (this.sessions.size + this.pending >= max) {
      throw new BrowserMcpError('LIMIT_REACHED', `Maximum number of sessions reached (${max})`, 'Close an unused session with browser_close_session.');
    }
    if (opts.authProfile && opts.persistentProfile) {
      throw new BrowserMcpError('INVALID_INPUT', 'Use either authProfile or persistentProfile, not both', 'A persistent profile already keeps its own cookies and storage.');
    }
    if (opts.authProfile || opts.persistentProfile) this.permissions.assert('auth_state_read');

    this.pending++;
    const started = Date.now();
    let context: BrowserContext | undefined;
    try {
      const base = { ...buildContextOptions(this.config, this.permissions), ...(opts.viewport ? { viewport: opts.viewport } : {}) };
      const id = `s_${randomBytes(5).toString('hex')}`;
      let kind: 'ephemeral' | 'persistent' = 'ephemeral';

      if (opts.persistentProfile) {
        assertProfileName(opts.persistentProfile);
        const inUse = [...this.sessions.values()].find((s) => s.persistentProfile === opts.persistentProfile);
        if (inUse) {
          throw new BrowserMcpError('INVALID_INPUT', `Persistent profile "${opts.persistentProfile}" is already open in session ${inUse.id}`, 'Reuse that session instead.');
        }
        const dir = path.join(this.config.paths.userDataDir, opts.persistentProfile);
        await ensureDir(dir);
        context = await this.browsers.launchPersistent(dir, base);
        kind = 'persistent';
      } else {
        const storageState = opts.authProfile ? await this.authStore.require(opts.authProfile) : undefined;
        context = await this.browsers.newContext({ ...base, ...(storageState ? { storageState } : {}) });
      }

      context.setDefaultTimeout(this.config.timeouts.defaultMs);
      context.setDefaultNavigationTimeout(this.config.timeouts.navigationMs);

      const session: BrowserSession = new BrowserSession({
        id,
        ...(opts.name ? { name: opts.name } : {}),
        kind,
        ...(opts.authProfile ? { authProfile: opts.authProfile } : {}),
        ...(opts.persistentProfile ? { persistentProfile: opts.persistentProfile } : {}),
        context,
        maxTabs: this.config.sessions.maxTabsPerSession,
        idleTimeoutMs: this.config.sessions.idleTimeoutMs,
        downloadDir: this.config.paths.downloadDir,
        downloadsAllowed: this.permissions.isAllowed('download'),
        tabEvents: {
          onTabEvent: (event, tab) => {
            this.logger.debug({ event, sessionId: id, tabId: tab.id, url: redactUrl(tab.url) }, event);
            if (event !== 'tab_opened' && event !== 'tab_closed') {
              this.execLog.add({ kind: 'lifecycle', status: event === 'tab_crashed' ? 'error' : 'info', event, sessionId: id, tabId: tab.id });
            }
          },
          onMainFrameNavigated: (tab, url) => void this.recheckNavigation(session, tab, url),
        },
        onDownload: (record) => {
          this.logger.info({ event: 'download', sessionId: id, tabId: record.tabId, status: record.status, file: record.suggestedFilename }, 'Download');
          this.execLog.add({ kind: 'lifecycle', status: record.status === 'saved' ? 'info' : 'denied', event: 'download', sessionId: id, tabId: record.tabId, details: { status: record.status, file: record.suggestedFilename } });
        },
      });

      await installSecurityRouting(context, this.permissions, (v) => this.onViolation(session, v));

      const ctx = context;
      ctx.on('close', () => {
        if (this.sessions.get(id) === session && !session.closed) this.forget(session, 'context_closed');
      });

      // Every session starts with one tab. Persistent contexts open with a page already.
      const existing = ctx.pages();
      if (existing.length > 0) for (const p of existing) session.tabs.register(p);
      else await session.tabs.create();

      this.sessions.set(id, session);
      const details = { kind, authProfile: opts.authProfile, persistentProfile: opts.persistentProfile, durationMs: Date.now() - started };
      this.logger.info({ event: 'session_created', sessionId: id, ...details }, 'Session created');
      this.execLog.add({ kind: 'lifecycle', status: 'info', event: 'session_created', sessionId: id, details });
      return session;
    } catch (err) {
      await context?.close().catch(() => undefined);
      throw err;
    } finally {
      this.pending--;
    }
  }

  get(sessionId: string): BrowserSession {
    const s = this.sessions.get(sessionId);
    if (!s || s.closed) {
      const live = [...this.sessions.keys()];
      throw new BrowserMcpError(
        'SESSION_NOT_FOUND',
        `Session "${sessionId}" does not exist or has been closed`,
        live.length ? `Live sessions: ${live.join(', ')}` : 'Create one with browser_create_session.',
      );
    }
    return s;
  }

  /**
   * Resolve the session a tool should act on. With no id: the only live session, or
   * a new default session when none exists (if sessions.autoCreate is on).
   */
  async resolve(sessionId?: string): Promise<BrowserSession> {
    let session: BrowserSession;
    if (sessionId) session = this.get(sessionId);
    else if (this.sessions.size === 1) session = [...this.sessions.values()][0]!;
    else if (this.sessions.size === 0) {
      if (!this.config.sessions.autoCreate) {
        throw new BrowserMcpError('SESSION_NOT_FOUND', 'No browser session exists', 'Create one with browser_create_session.');
      }
      session = await this.create({ name: 'default' });
    } else {
      throw new BrowserMcpError('INVALID_INPUT', 'Several sessions are open; specify sessionId', `Live sessions: ${[...this.sessions.keys()].join(', ')}`);
    }
    session.touch();
    return session;
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info());
  }

  all(): BrowserSession[] {
    return [...this.sessions.values()];
  }

  async close(sessionId: string, reason = 'requested'): Promise<void> {
    const session = this.get(sessionId);
    session.closed = true;
    session.closeReason = reason;
    this.sessions.delete(sessionId);
    try {
      await session.context.close();
    } catch (err) {
      this.logger.warn({ sessionId, err: (err as Error).message }, 'Error while closing session context');
    }
    this.logger.info({ event: 'session_closed', sessionId, reason }, 'Session closed');
    this.execLog.add({ kind: 'lifecycle', status: 'info', event: 'session_closed', sessionId, details: { reason } });
  }

  async closeAll(reason = 'shutdown'): Promise<void> {
    this.shuttingDown = reason === 'shutdown';
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id, reason).catch(() => undefined)));
  }

  /** Drop a session whose browser/context died underneath us. */
  private forget(session: BrowserSession, reason: string): void {
    if (session.closed) return;
    session.closed = true;
    session.closeReason = reason;
    this.sessions.delete(session.id);
    this.logger.warn({ event: 'session_lost', sessionId: session.id, reason }, 'Session lost');
    this.execLog.add({ kind: 'lifecycle', status: 'error', event: 'session_lost', sessionId: session.id, details: { reason } });
  }

  private onViolation(session: BrowserSession, v: SecurityViolation): void {
    session.recordViolation(v);
    this.logger.warn({ event: 'security_block', sessionId: session.id, type: v.type, url: redactUrl(v.url), method: v.method, reason: v.reason }, 'Request blocked by policy');
    this.execLog.add({ kind: 'security', status: 'denied', event: v.type, sessionId: session.id, details: { url: redactUrl(v.url), method: v.method, reason: v.reason } });
  }

  /**
   * Defense in depth for redirects and any navigation the router did not see:
   * if the main frame lands on a forbidden URL, leave it immediately.
   */
  private async recheckNavigation(session: BrowserSession, tab: Tab, url: string): Promise<void> {
    if (!/^(https?|file):/i.test(url)) return;
    const verdict = await this.permissions.domains.checkNavigation(url);
    if (verdict.allowed) return;
    this.onViolation(session, { type: 'navigation_blocked', url, method: 'GET', reason: `${verdict.reason} (post-navigation check)` });
    await tab.page.goto('about:blank').catch(() => undefined);
  }
}

/** Strip query strings and fragments (which often carry tokens) before logging URLs. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.search) u.search = '?[redacted]';
    if (u.hash) u.hash = '';
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return url.slice(0, 200);
  }
}
