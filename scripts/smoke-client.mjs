#!/usr/bin/env node
/**
 * End-to-end smoke test over real stdio, exactly as a desktop MCP client runs the server:
 * spawns `node dist/index.js`, connects an MCP client, drives a browser against a tiny
 * local page, and prints a summary. Run `npm run build` first.
 *
 *   node scripts/smoke-client.mjs            # 2025-era handshake (like most desktop clients)
 *   node scripts/smoke-client.mjs --modern   # 2026-07-28 era
 */
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modern = process.argv.includes('--modern');

const site = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<title>Smoke Test</title><h1>Hello from the smoke test</h1><label>Search <input name="q"></label><button>Go</button>');
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${site.address().port}/`;
const data = mkdtempSync(path.join(tmpdir(), 'bmcp-smoke-'));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'dist', 'index.js')],
  env: {
    ...process.env,
    BROWSER_MCP_ALLOW_LOCALHOST: 'true',
    BROWSER_MCP_LOG_FILE: 'false',
    BROWSER_MCP_LOG_LEVEL: 'warn',
    BROWSER_MCP_SCREENSHOT_DIR: path.join(data, 'screenshots'),
    BROWSER_MCP_AUTH_STORAGE_DIR: path.join(data, 'auth'),
  },
  stderr: 'inherit',
});
const client = new Client({ name: 'smoke-client', version: '1.0.0' }, modern ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {});

const step = async (label, fn) => {
  const t = Date.now();
  const out = await fn();
  console.log(`  ✓ ${label} (${Date.now() - t}ms)`);
  return out;
};
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  return r;
};

let failed = false;
try {
  console.log(`Smoke test (${modern ? '2026-07-28' : '2025'} era) against ${url}`);
  await step('connect over stdio', () => client.connect(transport));
  const info = client.getServerVersion();
  console.log(`    server: ${info.name} ${info.version}`);
  const { tools } = await step('list tools', () => client.listTools());
  console.log(`    ${tools.length} tools`);
  const created = await step('create session + navigate', () => call('browser_create_session', { url }));
  const sessionId = created.structuredContent.session.sessionId;
  await step('fill by label', () => call('browser_fill', { sessionId, target: { label: 'Search' }, value: 'playwright' }));
  const els = await step('interactive elements', () => call('browser_get_interactive_elements', { sessionId }));
  console.log(`    found: ${els.structuredContent.elements.map((e) => `${e.role} "${e.name}"`).join(', ')}`);
  const shot = await step('screenshot', () => call('browser_screenshot', { sessionId }));
  console.log(`    image content blocks: ${shot.content.filter((c) => c.type === 'image').length}`);
  const denied = await client.callTool({ name: 'browser_navigate', arguments: { sessionId, url: 'http://169.254.169.254/latest/meta-data' } });
  if (!denied.isError) throw new Error('metadata endpoint was not blocked');
  console.log('  ✓ private-network navigation refused');
  await step('close session', () => call('browser_close_session', { sessionId }));
  console.log('Smoke test passed.');
} catch (err) {
  failed = true;
  console.error('Smoke test FAILED:', err.message);
} finally {
  await client.close().catch(() => {});
  site.close();
  rmSync(data, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
