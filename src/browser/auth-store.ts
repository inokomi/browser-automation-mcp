import { chmod, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserContext } from 'playwright';
import { BrowserMcpError } from '../utils/errors.js';
import { assertProfileName, ensureDir } from '../utils/fs.js';

export interface AuthStateSummary {
  profile: string;
  updatedAt: string;
  cookieCount: number;
  /** Cookie domains only: never cookie names or values. */
  cookieDomains: string[];
  originCount: number;
  origins: string[];
}

interface StorageStateFile {
  cookies?: Array<{ domain?: string }>;
  origins?: Array<{ origin?: string }>;
}

/**
 * Saves and restores Playwright storage state (cookies + localStorage [+ IndexedDB])
 * as one JSON file per named profile. Files are written owner-only where the OS
 * supports it. Contents are never returned to the client or logged: only summaries.
 */
export class AuthStateStore {
  constructor(private readonly dir: string) {}

  pathFor(profile: string): string {
    assertProfileName(profile);
    return path.join(this.dir, `${profile}.json`);
  }

  async exists(profile: string): Promise<boolean> {
    try {
      return (await stat(this.pathFor(profile))).isFile();
    } catch {
      return false;
    }
  }

  /** Path of an existing profile, or a helpful error. */
  async require(profile: string): Promise<string> {
    if (!(await this.exists(profile))) {
      const available = (await this.list()).map((p) => p.profile);
      throw new BrowserMcpError(
        'INVALID_INPUT',
        `Authentication profile "${profile}" does not exist`,
        available.length ? `Available profiles: ${available.join(', ')}` : 'Log in within a session, then save it with browser_save_auth_state.',
      );
    }
    return this.pathFor(profile);
  }

  async save(context: BrowserContext, profile: string, includeIndexedDb = false): Promise<AuthStateSummary> {
    const target = this.pathFor(profile);
    await ensureDir(this.dir);
    const state = await context.storageState({ indexedDB: includeIndexedDb });
    // Write atomically so a crash never leaves a half-written state file behind.
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, target);
      await chmod(target, 0o600).catch(() => undefined);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new BrowserMcpError('FILESYSTEM_ERROR', `Could not save authentication state: ${(err as Error).message}`, undefined, { cause: err });
    }
    return this.summarize(profile, state, new Date());
  }

  async delete(profile: string): Promise<void> {
    await this.require(profile);
    await rm(this.pathFor(profile), { force: true });
  }

  async list(): Promise<AuthStateSummary[]> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: AuthStateSummary[] = [];
    for (const file of entries.filter((f) => f.endsWith('.json')).sort()) {
      const profile = file.slice(0, -5);
      try {
        const full = path.join(this.dir, file);
        const [text, st] = await Promise.all([readFile(full, 'utf8'), stat(full)]);
        out.push(this.summarize(profile, JSON.parse(text) as StorageStateFile, st.mtime));
      } catch {
        // unreadable or corrupt file: skip it rather than failing the listing
      }
    }
    return out;
  }

  private summarize(profile: string, state: StorageStateFile, updated: Date): AuthStateSummary {
    const cookies = state.cookies ?? [];
    const origins = state.origins ?? [];
    return {
      profile,
      updatedAt: updated.toISOString(),
      cookieCount: cookies.length,
      cookieDomains: [...new Set(cookies.map((c) => c.domain ?? '').filter(Boolean))].sort(),
      originCount: origins.length,
      origins: origins.map((o) => o.origin ?? '').filter(Boolean),
    };
  }
}
