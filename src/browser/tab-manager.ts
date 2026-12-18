import type { BrowserContext, Dialog, Page } from 'playwright';
import type { ConsoleEntry, DialogEntry, DialogMode, TabInfo } from '../types/index.js';
import { BrowserMcpError } from '../utils/errors.js';

const MAX_CONSOLE_ENTRIES = 200;

export interface Tab {
  readonly id: string;
  readonly page: Page;
  readonly createdAt: Date;
  readonly openerTabId?: string;
  crashed: boolean;
  readonly console: ConsoleEntry[];
  readonly dialogs: DialogEntry[];
}

export interface TabEvents {
  onTabEvent(event: 'tab_opened' | 'tab_closed' | 'tab_crashed' | 'tab_rejected', tab: { id: string; url: string }): void;
  /** Called on every main-frame navigation so policy can be re-checked (covers redirects). */
  onMainFrameNavigated(tab: Tab, url: string): void;
}

/**
 * Tracks the pages of one BrowserContext as addressable tabs. Pages opened by the
 * site (popups, target=_blank, window.open) are registered automatically.
 */
export class TabManager {
  private readonly tabs = new Map<string, Tab>();
  private readonly byPage = new WeakMap<Page, Tab>();
  private counter = 0;
  private activeId: string | undefined;
  dialogMode: DialogMode = 'dismiss';
  promptText: string | undefined;

  constructor(
    private readonly context: BrowserContext,
    private readonly maxTabs: number,
    private readonly events: TabEvents,
  ) {
    context.on('page', (page) => {
      if (this.byPage.has(page)) return;
      if (this.tabs.size >= this.maxTabs) {
        this.events.onTabEvent('tab_rejected', { id: '-', url: page.url() });
        void page.close().catch(() => undefined);
        return;
      }
      const opener = page.opener().then((o) => (o ? this.byPage.get(o)?.id : undefined)).catch(() => undefined);
      void opener.then((openerId) => this.register(page, openerId));
    });
  }

  /** Register a page as a tab (idempotent). */
  register(page: Page, openerTabId?: string): Tab {
    const existing = this.byPage.get(page);
    if (existing) return existing;
    const tab: Tab = {
      id: `t${++this.counter}`,
      page,
      createdAt: new Date(),
      ...(openerTabId ? { openerTabId } : {}),
      crashed: false,
      console: [],
      dialogs: [],
    };
    this.tabs.set(tab.id, tab);
    this.byPage.set(page, tab);
    this.activeId ??= tab.id;

    page.on('close', () => {
      this.tabs.delete(tab.id);
      if (this.activeId === tab.id) this.activeId = [...this.tabs.keys()].at(-1);
      this.events.onTabEvent('tab_closed', { id: tab.id, url: safeUrl(page) });
    });
    page.on('crash', () => {
      tab.crashed = true;
      this.events.onTabEvent('tab_crashed', { id: tab.id, url: safeUrl(page) });
    });
    page.on('console', (msg) => {
      const loc = msg.location();
      push(tab.console, {
        timestamp: new Date().toISOString(),
        type: msg.type(),
        text: msg.text().slice(0, 2_000),
        ...(loc.url ? { location: `${loc.url}:${loc.lineNumber}` } : {}),
      });
    });
    page.on('pageerror', (err) => {
      push(tab.console, { timestamp: new Date().toISOString(), type: 'pageerror', text: `${err.name}: ${err.message}`.slice(0, 2_000) });
    });
    page.on('dialog', (dialog) => void this.handleDialog(tab, dialog));
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) this.events.onMainFrameNavigated(tab, frame.url());
    });
    this.events.onTabEvent('tab_opened', { id: tab.id, url: safeUrl(page) });
    return tab;
  }

  private async handleDialog(tab: Tab, dialog: Dialog): Promise<void> {
    // beforeunload must be accepted or the page can never be closed/navigated.
    const accept = this.dialogMode === 'accept' || dialog.type() === 'beforeunload';
    try {
      if (accept) await dialog.accept(dialog.type() === 'prompt' ? this.promptText : undefined);
      else await dialog.dismiss();
    } catch {
      // dialog may already be handled if the page closed
    }
    if (tab.dialogs.length >= 50) tab.dialogs.shift();
    tab.dialogs.push({ timestamp: new Date().toISOString(), type: dialog.type(), message: dialog.message().slice(0, 1_000), action: accept ? 'accepted' : 'dismissed' });
  }

  async create(): Promise<Tab> {
    if (this.tabs.size >= this.maxTabs) {
      throw new BrowserMcpError('LIMIT_REACHED', `Tab limit reached (${this.maxTabs})`, 'Close an unused tab with browser_close_tab.');
    }
    const page = await this.context.newPage();
    const tab = this.register(page);
    this.activeId = tab.id;
    return tab;
  }

  get(tabId?: string): Tab {
    const id = tabId ?? this.activeId;
    if (!id) throw new BrowserMcpError('TAB_NOT_FOUND', 'This session has no open tabs', 'Open one with browser_new_tab.');
    const tab = this.tabs.get(id);
    if (!tab) {
      throw new BrowserMcpError('TAB_NOT_FOUND', `Tab "${id}" does not exist in this session`, `Open tabs: ${[...this.tabs.keys()].join(', ') || 'none'}. Use browser_list_tabs.`);
    }
    if (tab.page.isClosed()) {
      this.tabs.delete(id);
      throw new BrowserMcpError('TAB_CLOSED', `Tab "${id}" has been closed`);
    }
    if (tab.crashed) {
      throw new BrowserMcpError('TAB_CRASHED', `Tab "${id}" has crashed`, 'Close it with browser_close_tab and open a new one.');
    }
    return tab;
  }

  idOf(page: Page): string | undefined {
    return this.byPage.get(page)?.id;
  }

  /** The tab without liveness checks (for closing/inspecting crashed tabs). */
  peek(tabId: string): Tab | undefined {
    return this.tabs.get(tabId);
  }

  get activeTabId(): string | undefined {
    return this.activeId;
  }

  get size(): number {
    return this.tabs.size;
  }

  async activate(tabId: string): Promise<Tab> {
    const tab = this.get(tabId);
    this.activeId = tab.id;
    // Visible effect in headed mode; harmless in headless.
    await tab.page.bringToFront().catch(() => undefined);
    return tab;
  }

  async close(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new BrowserMcpError('TAB_NOT_FOUND', `Tab "${tabId}" does not exist in this session`);
    await tab.page.close({ runBeforeUnload: false });
    this.tabs.delete(tabId);
    if (this.activeId === tabId) this.activeId = [...this.tabs.keys()].at(-1);
  }

  async list(): Promise<TabInfo[]> {
    return Promise.all([...this.tabs.values()].map((t) => this.info(t)));
  }

  async info(tab: Tab): Promise<TabInfo> {
    let title = '';
    if (!tab.crashed && !tab.page.isClosed()) {
      title = await Promise.race([tab.page.title(), new Promise<string>((r) => setTimeout(() => r(''), 1_000))]).catch(() => '');
    }
    return {
      tabId: tab.id,
      url: safeUrl(tab.page),
      title,
      active: tab.id === this.activeId,
      crashed: tab.crashed,
      ...(tab.openerTabId ? { openerTabId: tab.openerTabId } : {}),
      createdAt: tab.createdAt.toISOString(),
    };
  }

  /** Wait (briefly) for popups the site opened to be registered. */
  async settle(): Promise<void> {
    await new Promise((r) => setImmediate(r));
  }
}

function push(list: ConsoleEntry[], entry: ConsoleEntry): void {
  list.push(entry);
  if (list.length > MAX_CONSOLE_ENTRIES) list.shift();
}

function safeUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return '';
  }
}
