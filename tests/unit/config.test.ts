import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ConfigError, PROJECT_ROOT, configFromEnv, loadConfig } from '../../src/config/index.js';

const base = path.join(tmpdir(), 'bmcp-config-base');

describe('loadConfig', () => {
  it('applies secure defaults', () => {
    const c = loadConfig({ env: {}, baseDir: base });
    expect(c.browser.type).toBe('chromium');
    expect(c.browser.headless).toBe(true);
    expect(c.permissions.allowJavaScriptExecution).toBe(false);
    expect(c.permissions.allowUploads).toBe(false);
    expect(c.permissions.allowDownloads).toBe(false);
    expect(c.permissions.domains.allowLocalhost).toBe(false);
    expect(c.permissions.domains.allowPrivateNetwork).toBe(false);
    expect(c.permissions.sensitiveActions.confirmation).toBe('elicit');
    expect(c.paths.screenshotDir).toBe(path.join(base, 'screenshots'));
  });

  it('layers file < env < overrides and resolves file paths relative to the file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bmcp-cfg-'));
    const file = path.join(dir, 'cfg.json');
    await writeFile(
      file,
      JSON.stringify({
        browser: { headless: false, viewport: { width: 1024, height: 768 } },
        sessions: { maxSessions: 7 },
        paths: { screenshotDir: 'shots' },
        permissions: { domains: { allowedDomains: ['example.com'] } },
      }),
    );
    const c = loadConfig({
      env: { BROWSER_MCP_HEADLESS: 'true', BROWSER_MCP_BLOCKED_DOMAINS: 'evil.com, *.ads.net' },
      configPath: file,
      overrides: { sessions: { maxSessions: 2 } },
      baseDir: base,
    });
    expect(c.browser.headless).toBe(true); // env beats file
    expect(c.browser.viewport).toEqual({ width: 1024, height: 768 }); // file kept
    expect(c.sessions.maxSessions).toBe(2); // override beats file
    expect(c.paths.screenshotDir).toBe(path.join(dir, 'shots'));
    expect(c.permissions.domains.allowedDomains).toEqual(['example.com']);
    expect(c.permissions.domains.blockedDomains).toEqual(['evil.com', '*.ads.net']);
    expect(c.configFile).toBe(file);
  });

  it('rejects invalid values with clear messages', () => {
    expect(() => loadConfig({ env: { BROWSER_MCP_HEADLESS: 'maybe' }, baseDir: base })).toThrow(/BROWSER_MCP_HEADLESS must be a boolean/);
    expect(() => loadConfig({ env: { BROWSER_MCP_MAX_SESSIONS: 'lots' }, baseDir: base })).toThrow(/must be an integer/);
    expect(() => loadConfig({ env: { BROWSER_MCP_BROWSER: 'netscape' }, baseDir: base })).toThrow(/must be one of chromium, firefox, webkit/);
    expect(() => loadConfig({ env: { BROWSER_MCP_REQUIRE_CONFIRMATION: 'evaluate,launch_missiles' }, baseDir: base })).toThrow(/unknown action "launch_missiles"/);
    expect(() => loadConfig({ env: {}, overrides: { sessions: { maxSessions: 0 } }, baseDir: base })).toThrow(ConfigError);
    expect(() => loadConfig({ env: {}, overrides: { bogus: true } as any, baseDir: base })).toThrow(/Invalid configuration/);
    expect(() => loadConfig({ env: {}, configPath: path.join(base, 'missing.json'), baseDir: base })).toThrow(/Config file not found/);
  });

  it('rejects unsafe browser launch arguments unless explicitly allowed', () => {
    expect(() => loadConfig({ env: { BROWSER_MCP_BROWSER_ARGS: '--remote-debugging-port=9222' }, baseDir: base })).toThrow(/considered unsafe/);
    expect(() => loadConfig({ env: { BROWSER_MCP_BROWSER_ARGS: '--disable-web-security' }, baseDir: base })).toThrow(/unsafe/);
    const ok = loadConfig({ env: { BROWSER_MCP_BROWSER_ARGS: '--no-sandbox', BROWSER_MCP_ALLOW_UNSAFE_ARGS: 'true' }, baseDir: base });
    expect(ok.browser.args).toEqual(['--no-sandbox']);
    expect(loadConfig({ env: { BROWSER_MCP_BROWSER_ARGS: '--lang=de-DE' }, baseDir: base }).browser.args).toEqual(['--lang=de-DE']);
  });

  it('accepts the shipped config.example.json and .env.example unchanged', () => {
    const fromFile = loadConfig({ env: {}, configPath: path.join(PROJECT_ROOT, 'config.example.json'), baseDir: base });
    expect(fromFile.permissions.sensitiveActions.confirmation).toBe('elicit');
    const env = parseEnv(readFileSync(path.join(PROJECT_ROOT, '.env.example'), 'utf8'));
    const fromEnv = loadConfig({ env, baseDir: base });
    expect(fromEnv.browser.viewport).toEqual({ width: 1280, height: 800 });
    // The examples document the defaults: both must match a config built from nothing.
    const defaults = loadConfig({ env: {}, baseDir: base });
    expect(fromEnv.permissions).toEqual(defaults.permissions);
    const { configFile: _ignored, ...fileRest } = fromFile;
    expect(fileRest.permissions).toEqual(defaults.permissions);
    expect(fileRest.sessions).toEqual(defaults.sessions);
  });

  it('parses viewport and list env vars', () => {
    const layer = configFromEnv({ BROWSER_MCP_VIEWPORT: '800x600', BROWSER_MCP_ALLOWED_DOMAINS: 'a.com,,b.com ' }) as any;
    expect(layer.browser.viewport).toEqual({ width: 800, height: 600 });
    expect(layer.permissions.domains.allowedDomains).toEqual(['a.com', 'b.com']);
  });
});
