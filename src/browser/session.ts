import path from 'node:path';
import type { BrowserContext, Download, Page } from 'playwright';
import type { DownloadRecord, SessionInfo } from '../types/index.js';
import { ensureDir, safeFileName, timestampForFile } from '../utils/fs.js';
import type { SecurityViolation } from './browser-context.js';
import { TabManager, type TabEvents } from './tab-manager.js';

export interface SessionOptions {
  id: string;
  name?: string;
  kind: 'ephemeral' | 'persistent';
  authProfile?: string;
  persistentProfile?: string;
  context: BrowserContext;
  maxTabs: number;
  idleTimeoutMs: number;
  downloadDir: string;
  downloadsAllowed: boolean;
  tabEvents: TabEvents;
  onDownload(record: DownloadRecord): void;
}

const MAX_RECORDS = 100;

/** One isolated browsing session: a BrowserContext plus its tabs and bookkeeping. */
export class BrowserSession {
  readonly id: string;
  readonly name: string | undefined;
  readonly kind: 'ephemeral' | 'persistent';
  readonly authProfile: string | undefined;
  readonly persistentProfile: string | undefined;
  readonly context: BrowserContext;
  readonly tabs: TabManager;
  readonly createdAt = new Date();
  readonly downloads: DownloadRecord[] = [];
  readonly violations: Array<SecurityViolation & { timestamp: string }> = [];
  lastUsedAt = new Date();
  closed = false;
  closeReason: string | undefined;

  constructor(private readonly opts: SessionOptions) {
    this.id = opts.id;
    this.name = opts.name;
    this.kind = opts.kind;
    this.authProfile = opts.authProfile;
    this.persistentProfile = opts.persistentProfile;
    this.context = opts.context;
    this.tabs = new TabManager(opts.context, opts.maxTabs, opts.tabEvents);
    const watch = (page: Page) => page.on('download', (d) => void this.handleDownload(page, d));
    opts.context.on('page', watch);
    for (const page of opts.context.pages()) watch(page);
  }

  touch(): void {
    this.lastUsedAt = new Date();
  }

  recordViolation(v: SecurityViolation): void {
    this.violations.push({ ...v, timestamp: new Date().toISOString() });
    if (this.violations.length > MAX_RECORDS) this.violations.shift();
  }

  private async handleDownload(page: Page, download: Download): Promise<void> {
    const tabId = this.tabs.idOf(page) ?? 'unknown';
    const base: Omit<DownloadRecord, 'status'> = {
      timestamp: new Date().toISOString(),
      tabId,
      url: download.url(),
      suggestedFilename: download.suggestedFilename(),
    };
    let record: DownloadRecord;
    if (!this.opts.downloadsAllowed) {
      await download.cancel().catch(() => undefined);
      record = { ...base, status: 'blocked', error: 'downloads are disabled' };
    } else {
      try {
        const dir = path.join(this.opts.downloadDir, this.id);
        await ensureDir(dir);
        const target = path.join(dir, `${timestampForFile()}_${safeFileName(download.suggestedFilename(), 'download')}`);
        await download.saveAs(target);
        record = { ...base, status: 'saved', savedPath: target };
      } catch (err) {
        record = { ...base, status: 'failed', error: (err as Error).message.split('\n')[0]! };
      }
    }
    this.downloads.push(record);
    if (this.downloads.length > MAX_RECORDS) this.downloads.shift();
    this.opts.onDownload(record);
  }

  info(): SessionInfo {
    return {
      sessionId: this.id,
      ...(this.name ? { name: this.name } : {}),
      kind: this.kind,
      ...(this.authProfile ? { authProfile: this.authProfile } : {}),
      ...(this.persistentProfile ? { persistentProfile: this.persistentProfile } : {}),
      createdAt: this.createdAt.toISOString(),
      lastUsedAt: this.lastUsedAt.toISOString(),
      ...(this.opts.idleTimeoutMs > 0 ? { idleExpiresAt: new Date(this.lastUsedAt.getTime() + this.opts.idleTimeoutMs).toISOString() } : {}),
      tabCount: this.tabs.size,
      ...(this.tabs.activeTabId ? { activeTabId: this.tabs.activeTabId } : {}),
    };
  }
}
