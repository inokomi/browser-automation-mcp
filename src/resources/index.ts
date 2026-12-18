import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import { describeConfig } from '../config/index.js';
import type { CoreServices } from '../tools/registry.js';
import { listScreenshots } from '../tools/screenshots/index.js';
import { BrowserMcpError } from '../utils/errors.js';
import { isWithin } from '../utils/fs.js';

const json = (uri: URL, data: unknown) => ({
  contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
});

/**
 * Read-only context a client can attach without spending tool calls: what the
 * server is allowed to do, what is open, recent activity, and saved screenshots.
 */
export function registerResources(server: McpServer, deps: CoreServices): void {
  server.registerResource(
    'permissions',
    'browser://permissions',
    {
      title: 'Effective permissions',
      description: 'What this server is configured to allow (domains, read-only mode, uploads, downloads, JS execution, confirmation policy).',
      mimeType: 'application/json',
    },
    async (uri) => json(uri, { capabilities: deps.permissions.summary(), ...describeConfig(deps.config) }),
  );

  server.registerResource(
    'sessions',
    'browser://sessions',
    { title: 'Live browser sessions', description: 'Open sessions and their tabs (ids, URLs, titles).', mimeType: 'application/json' },
    async (uri) =>
      json(uri, {
        sessions: await Promise.all(deps.sessions.all().map(async (s) => ({ ...s.info(), tabs: await s.tabs.list() }))),
      }),
  );

  server.registerResource(
    'recent-logs',
    'browser://logs/recent',
    { title: 'Recent execution log', description: 'The last 100 execution records (tool calls, lifecycle and security events).', mimeType: 'application/json' },
    async (uri) => json(uri, { records: deps.execLog.query({ limit: 100 }) }),
  );

  const dir = deps.config.paths.screenshotDir;
  server.registerResource(
    'screenshot',
    new ResourceTemplate('browser://screenshots/{file}', {
      list: async () => ({
        resources: (await listScreenshots(dir, 100)).map((s) => ({
          uri: s.uri,
          name: s.file,
          mimeType: s.file.endsWith('.png') ? 'image/png' : 'image/jpeg',
          description: `Screenshot saved ${s.createdAt} (${s.bytes} bytes)`,
        })),
      }),
    }),
    { title: 'Saved screenshots', description: 'Screenshots captured by browser_screenshot.' },
    async (uri, variables) => {
      const raw = Array.isArray(variables.file) ? variables.file[0] : variables.file;
      const file = decodeURIComponent(String(raw ?? ''));
      const full = path.resolve(dir, file);
      if (!/^[\w.-]+\.(png|jpe?g)$/i.test(file) || !isWithin(full, dir)) {
        throw new BrowserMcpError('INVALID_INPUT', `Invalid screenshot name: ${file}`);
      }
      let data: Buffer;
      try {
        data = await readFile(full);
      } catch {
        throw new BrowserMcpError('FILESYSTEM_ERROR', `Screenshot not found: ${file}`);
      }
      return { contents: [{ uri: uri.href, mimeType: file.endsWith('.png') ? 'image/png' : 'image/jpeg', blob: data.toString('base64') }] };
    },
  );
}
