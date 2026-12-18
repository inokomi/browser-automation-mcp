import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../helpers/fixture-server.js';
import { createHarness, type Harness } from '../helpers/harness.js';

let site: FixtureServer;
let h: Harness;

beforeAll(async () => {
  site = await startFixtureServer();
  h = await createHarness({ config: { sessions: { maxSessions: 3 } } });
});
afterAll(async () => {
  await h?.close();
  await site?.close();
});

describe('MCP surface', () => {
  it('lists tools from every category with input schemas', async () => {
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of [
      'browser_create_session', 'browser_list_sessions', 'browser_close_session',
      'browser_new_tab', 'browser_list_tabs', 'browser_switch_tab', 'browser_close_tab', 'browser_get_active_tab',
      'browser_navigate', 'browser_back', 'browser_forward', 'browser_reload', 'browser_wait', 'browser_get_page_info',
      'browser_click', 'browser_type', 'browser_fill', 'browser_select_option', 'browser_press_key', 'browser_hover', 'browser_scroll',
      'browser_get_text', 'browser_get_html', 'browser_get_interactive_elements', 'browser_get_element_attributes', 'browser_snapshot',
      'browser_screenshot', 'browser_save_auth_state', 'browser_list_auth_states', 'browser_get_logs', 'browser_server_status',
    ]) {
      expect(names).toContain(expected);
    }
    const nav = tools.find((t) => t.name === 'browser_navigate')!;
    expect(nav.inputSchema.properties).toHaveProperty('url');
    expect(nav.annotations?.openWorldHint).toBe(true);
  });

  it('exposes resources and prompts', async () => {
    const { resources } = await h.client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(expect.arrayContaining(['browser://permissions', 'browser://sessions', 'browser://logs/recent']));
    const perms = await h.client.readResource({ uri: 'browser://permissions' });
    expect(JSON.parse((perms.contents[0] as any).text).capabilities.navigate).toBe(true);
    const { prompts } = await h.client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(expect.arrayContaining(['login_and_save_auth', 'inspect_page', 'fill_form']));
    const prompt = await h.client.getPrompt({ name: 'login_and_save_auth', arguments: { url: 'https://example.com/login', profile: 'ex' } });
    expect((prompt.messages[0]!.content as any).text).toContain('Never ask me to paste passwords');
  });
});

describe('session lifecycle', () => {
  it('creates a session, keeps state across calls, and closes it', async () => {
    const created = await h.ok('browser_create_session', { name: 'one', url: site.url('/') });
    const sessionId = created.session.sessionId as string;
    expect(sessionId).toMatch(/^s_[0-9a-f]{10}$/);
    expect(created.navigation.title).toBe('Fixture Home');

    // State persists between independent tool calls.
    await h.ok('browser_click', { sessionId, target: { role: 'button', name: 'Increment' } });
    await h.ok('browser_click', { sessionId, target: { role: 'button', name: 'Increment' } });
    const text = await h.ok('browser_get_text', { sessionId, target: { selector: '#count' } });
    expect(text.text).toBe('2');

    const listed = await h.ok('browser_list_sessions');
    expect(listed.sessions.map((s: any) => s.sessionId)).toContain(sessionId);

    await h.ok('browser_close_session', { sessionId });
    const after = await h.call('browser_get_text', { sessionId });
    expect(after.isError).toBe(true);
    expect(after.data.error.code).toBe('SESSION_NOT_FOUND');
  });

  it('keeps sessions isolated from each other', async () => {
    const a = (await h.ok('browser_create_session', { name: 'a', url: site.url('/login') })).session.sessionId;
    const b = (await h.ok('browser_create_session', { name: 'b' })).session.sessionId;
    await h.ok('browser_navigate', { sessionId: a, url: site.url('/whoami') });
    await h.ok('browser_navigate', { sessionId: b, url: site.url('/whoami') });
    expect((await h.ok('browser_get_text', { sessionId: a, target: { selector: '#status' } })).text).toBe('authenticated');
    expect((await h.ok('browser_get_text', { sessionId: b, target: { selector: '#status' } })).text).toBe('anonymous');

    // Without sessionId and with several sessions open, the server refuses to guess.
    const ambiguous = await h.call('browser_get_page_info');
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.data.error.message).toContain('specify sessionId');

    await h.ok('browser_close_session', { sessionId: a });
    await h.ok('browser_close_session', { sessionId: b });
  });

  it('enforces the session limit', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await h.ok('browser_create_session')).session.sessionId);
    const over = await h.call('browser_create_session');
    expect(over.isError).toBe(true);
    expect(over.data.error.code).toBe('LIMIT_REACHED');
    for (const id of ids) await h.ok('browser_close_session', { sessionId: id });
  });

  it('auto-creates a default session when none exists', async () => {
    expect(h.app.sessions.size).toBe(0);
    const nav = await h.ok('browser_navigate', { url: site.url('/second') });
    expect(nav.title).toBe('Second Page');
    expect(h.app.sessions.size).toBe(1);
    expect(h.app.sessions.list()[0]!.name).toBe('default');
    await h.app.sessions.closeAll('test');
  });

  it('expires idle sessions', async () => {
    const id = (await h.ok('browser_create_session')).session.sessionId;
    const session = h.app.sessions.get(id);
    const closed = await h.app.sessions.sweepIdle(session.lastUsedAt.getTime() + h.app.config.sessions.idleTimeoutMs + 1);
    expect(closed).toContain(id);
    expect((await h.call('browser_get_session', { sessionId: id })).data.error.code).toBe('SESSION_NOT_FOUND');
  });

  it('recovers when the browser disconnects unexpectedly', async () => {
    const id = (await h.ok('browser_create_session')).session.sessionId;
    const browser = await h.app.browsers.getBrowser();
    await browser.close(); // simulate a crash
    await new Promise((r) => setTimeout(r, 100));
    const res = await h.call('browser_get_page_info', { sessionId: id });
    expect(res.isError).toBe(true);
    expect(res.data.error.code).toBe('SESSION_NOT_FOUND');
    const lost = h.app.execLog.query({ kind: 'lifecycle' }).map((r) => r.event);
    expect(lost).toContain('session_lost');
    // A new session relaunches the browser transparently.
    const fresh = await h.ok('browser_create_session', { url: site.url('/second') });
    expect(fresh.navigation.title).toBe('Second Page');
    await h.app.sessions.closeAll('test');
  });

  it('returns validation errors for bad input instead of crashing', async () => {
    const res = await h.call('browser_click', { target: { role: 'button', text: 'x' } });
    expect(res.isError).toBe(true);
    const status = await h.ok('browser_server_status');
    expect(status.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });
});
