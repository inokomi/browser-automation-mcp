export interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  crashed: boolean;
  openerTabId?: string;
  createdAt: string;
}

export interface SessionInfo {
  sessionId: string;
  name?: string;
  kind: 'ephemeral' | 'persistent';
  authProfile?: string;
  persistentProfile?: string;
  createdAt: string;
  lastUsedAt: string;
  idleExpiresAt?: string;
  tabCount: number;
  activeTabId?: string;
}

export interface ConsoleEntry {
  timestamp: string;
  type: string;
  text: string;
  location?: string;
}

export interface DialogEntry {
  timestamp: string;
  type: string;
  message: string;
  action: 'accepted' | 'dismissed';
}

export interface DownloadRecord {
  timestamp: string;
  tabId: string;
  url: string;
  suggestedFilename: string;
  savedPath?: string;
  status: 'saved' | 'failed' | 'blocked';
  error?: string;
}

export type DialogMode = 'accept' | 'dismiss';
