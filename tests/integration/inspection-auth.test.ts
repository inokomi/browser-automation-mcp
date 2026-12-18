import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../helpers/fixture-server.js';
import { createHarness, type Harness } from '../helpers/harness.js';

let site: FixtureServer;
let h: Harness;
let sessionId: string;

beforeAll(async () => {
  site = await startFixtureServer();
  h = await createHarness({
    config: {
      output: { maxTextChars: 500, inlineScreenshotMaxBytes: 2_000_000 },
      // Operator pre-authorizes auth-state saving for this suite (confirmation is covered in permissions tests).
      permissions: { sensitiveActions: { confirmation: 'allow' } },
    },
  });
  sessionId = (await h.ok('browser_create_session', { url: site.url('/') })).session.sessionId;
});
afterAll(async () => {
  await h?.close();
  await site?.close();
});

describe('DOM inspection', () => {
  it('extracts visible text only', async () => {
    const res = await h.ok('browser_get_text', { sessionId });
    expect(res.text).toContain('Welcome to the fixture site');
    expect(res.text).not.toContain('This text is hidden');
    expect(res.truncated).toBe(false);
  });

  it('respects an explicit maxChars', async () => {
    const res = await h.ok('browser_get_text', { sessionId, maxChars: 100 });
    expect(res.text.length).toBeLessThan(200);
    expect(res.text).toContain('[truncated');
  });

  it('lists interactive elements with usable locators', async () => {
    const res = await h.ok('browser_get_interactive_elements', { sessionId });
    const inc = res.elements.find((e: any) => e.name === 'Increment');
    expect(inc).toMatchObject({ tag: 'button', role: 'button', locator: { role: 'button', name: 'Increment', exact: true } });
    expect(res.elements.some((e: any) => e.role === 'link' && e.name === 'Form page')).toBe(true);
    // The suggested locator works as-is with the interaction tools.
    await h.ok('browser_click', { sessionId, target: inc.locator });
  });

  it('scopes interactive elements and never returns password values', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/form') });
    await h.ok('browser_fill', { sessionId, target: { label: 'Password' }, value: 'hunter2-secret' });
    await h.ok('browser_fill', { sessionId, target: { label: 'Full name' }, value: 'Ada' });
    const res = await h.ok('browser_get_interactive_elements', { sessionId, within: { selector: 'form' } });
    expect(res.elements.find((e: any) => e.name === 'Full name').value).toBe('Ada');
    expect(res.elements.find((e: any) => e.type === 'password').value).toBeUndefined();
    const attrs = await h.ok('browser_get_element_attributes', { sessionId, target: { label: 'Password' } });
    expect(JSON.stringify(attrs)).not.toContain('hunter2');
    expect(attrs).toMatchObject({ tag: 'input', visible: true, enabled: true, editable: true });
    expect(attrs.attributes.type).toBe('password');
    expect(JSON.stringify(h.app.execLog.query({ limit: 500 }))).not.toContain('hunter2');
  });

  it('returns an accessibility snapshot', async () => {
    const res = await h.ok('browser_snapshot', { sessionId });
    expect(res.snapshot).toContain('textbox "Full name"');
    expect(res.snapshot).toContain('button "Send"');
  });

  it('returns HTML on explicit request, stripped and bounded', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/') });
    const res = await h.ok('browser_get_html', { sessionId, target: { selector: 'header' } });
    expect(res.html).toMatch(/^<header>/);
    expect(res.html).toContain('<h1>Fixture Home</h1>');
    const page = await h.ok('browser_get_html', { sessionId, maxChars: 500 });
    expect(page.truncated).toBe(true);
    expect(page.html).not.toContain("console.log('fixture loaded')");
  });

  it('captures console messages', async () => {
    const res = await h.ok('browser_get_console', { sessionId, types: ['log', 'error'] });
    expect(res.messages.map((m: any) => m.text)).toEqual(expect.arrayContaining(['fixture loaded', 'fixture error message']));
  });
});

describe('screenshots', () => {
  it('captures viewport, full page and element screenshots to disk and inline', async () => {
    const vp = await h.call('browser_screenshot', { sessionId });
    expect(vp.isError).toBe(false);
    expect(vp.data).toMatchObject({ format: 'png', mode: 'viewport', inlined: true });
    expect(existsSync(vp.data.path)).toBe(true);
    const image = vp.raw.content.find((c: any) => c.type === 'image');
    expect(image.mimeType).toBe('image/png');
    expect(Buffer.from(image.data, 'base64').subarray(1, 4).toString()).toBe('PNG');

    const full = await h.ok('browser_screenshot', { sessionId, fullPage: true, format: 'jpeg', quality: 60, inline: false });
    expect(full.mode).toBe('full page');
    expect(full.file).toMatch(/\.jpg$/);
    expect(readFileSync(full.path).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(full.bytes).toBeGreaterThan(vp.data.bytes / 4);

    const el = await h.ok('browser_screenshot', { sessionId, target: { selector: '#intro' }, name: 'intro' });
    expect(el.file).toMatch(/^intro_/);
  });

  it('lists screenshots and serves them as resources', async () => {
    const list = await h.ok('browser_list_screenshots');
    expect(list.screenshots.length).toBeGreaterThanOrEqual(3);
    const res = await h.client.readResource({ uri: list.screenshots[0].uri });
    expect((res.contents[0] as any).blob.length).toBeGreaterThan(100);
    const { resources } = await h.client.listResources();
    expect(resources.some((r) => r.uri.startsWith('browser://screenshots/'))).toBe(true);
    await expect(h.client.readResource({ uri: 'browser://screenshots/..%2F..%2Fsecret.png' })).rejects.toThrow();
  });

  it('rejects contradictory options', async () => {
    const res = await h.call('browser_screenshot', { sessionId, fullPage: true, target: { selector: 'body' } });
    expect(res.data.error.code).toBe('INVALID_INPUT');
  });
});

describe('authentication state', () => {
  it('saves login state and restores it into a new session', async () => {
    const login = (await h.ok('browser_create_session', { url: site.url('/login') })).session.sessionId;
    const saved = await h.ok('browser_save_auth_state', { sessionId: login, profile: 'fixture' });
    expect(saved).toMatchObject({ saved: true, profile: 'fixture', cookieCount: 1, cookieDomains: ['127.0.0.1'], originCount: 1 });
    // Summaries never contain secrets.
    expect(JSON.stringify(saved)).not.toContain('secret-token-value');
    expect(readFileSync(h.app.sessions.authStore.pathFor('fixture'), 'utf8')).toContain('secret-token-value');
    await h.ok('browser_close_session', { sessionId: login });

    const restored = await h.ok('browser_create_session', { authProfile: 'fixture', url: site.url('/whoami') });
    const rid = restored.session.sessionId;
    expect(restored.session.authProfile).toBe('fixture');
    expect((await h.ok('browser_get_text', { sessionId: rid, target: { selector: '#status' } })).text).toBe('authenticated');
    expect((await h.ok('browser_get_text', { sessionId: rid, target: { selector: '#pref' } })).text).toBe('dark');
    await h.ok('browser_close_session', { sessionId: rid });
  });

  it('keeps separate auth states per profile and refuses accidental overwrite', async () => {
    const anon = (await h.ok('browser_create_session', { url: site.url('/second') })).session.sessionId;
    await h.ok('browser_save_auth_state', { sessionId: anon, profile: 'anonymous' });
    const again = await h.ok('browser_save_auth_state', { sessionId: anon, profile: 'anonymous' });
    expect(again.saved).toBe(false);
    await h.ok('browser_close_session', { sessionId: anon });

    const profiles = (await h.ok('browser_list_auth_states')).profiles;
    expect(profiles.map((p: any) => p.profile)).toEqual(['anonymous', 'fixture']);
    expect(profiles.find((p: any) => p.profile === 'anonymous').cookieCount).toBe(0);

    const s = (await h.ok('browser_create_session', { authProfile: 'anonymous', url: site.url('/whoami') })).session.sessionId;
    expect((await h.ok('browser_get_text', { sessionId: s, target: { selector: '#status' } })).text).toBe('anonymous');
    await h.ok('browser_close_session', { sessionId: s });

    await h.ok('browser_delete_auth_state', { profile: 'anonymous' });
    expect((await h.ok('browser_list_auth_states')).profiles.map((p: any) => p.profile)).toEqual(['fixture']);
  });

  it('validates profile names and missing profiles', async () => {
    const traversal = await h.call('browser_save_auth_state', { sessionId, profile: '../../etc/x' });
    expect(traversal.isError).toBe(true);
    const missing = await h.call('browser_create_session', { authProfile: 'nope' });
    expect(missing.data.error.message).toContain('does not exist');
  });

  it('persists a browser profile on disk across sessions', async () => {
    const p1 = (await h.ok('browser_create_session', { persistentProfile: 'persist', url: site.url('/login') })).session;
    expect(p1.kind).toBe('persistent');
    const dup = await h.call('browser_create_session', { persistentProfile: 'persist' });
    expect(dup.data.error.message).toContain('already open');
    await h.ok('browser_close_session', { sessionId: p1.sessionId });

    const p2 = (await h.ok('browser_create_session', { persistentProfile: 'persist', url: site.url('/whoami') })).session;
    // Session cookies are not persisted by Chromium, but localStorage is.
    expect((await h.ok('browser_get_text', { sessionId: p2.sessionId, target: { selector: '#pref' } })).text).toBe('dark');
    await h.ok('browser_close_session', { sessionId: p2.sessionId });
  });
});
