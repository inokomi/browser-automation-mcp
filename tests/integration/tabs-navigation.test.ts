import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../helpers/fixture-server.js';
import { createHarness, type Harness } from '../helpers/harness.js';

let site: FixtureServer;
let h: Harness;
let sessionId: string;

beforeAll(async () => {
  site = await startFixtureServer();
  h = await createHarness({ config: { sessions: { maxTabsPerSession: 4 } } });
  sessionId = (await h.ok('browser_create_session', { url: site.url('/') })).session.sessionId;
});
afterAll(async () => {
  await h?.close();
  await site?.close();
});

describe('tab management', () => {
  it('opens, lists, switches and closes tabs independently', async () => {
    const first = (await h.ok('browser_get_active_tab', { sessionId })).tab.tabId;
    const second = await h.ok('browser_new_tab', { sessionId, url: site.url('/second') });
    expect(second.tab.active).toBe(true);
    expect(second.navigation.title).toBe('Second Page');

    const list = await h.ok('browser_list_tabs', { sessionId });
    expect(list.tabs).toHaveLength(2);
    expect(list.tabs.map((t: any) => t.title)).toEqual(['Fixture Home', 'Second Page']);

    // Acting on a specific tab doesn't touch the other.
    await h.ok('browser_navigate', { sessionId, tabId: first, url: site.url('/form') });
    const info2 = await h.ok('browser_get_page_info', { sessionId, tabId: second.tab.tabId });
    expect(info2.title).toBe('Second Page');

    await h.ok('browser_switch_tab', { sessionId, tabId: first });
    expect((await h.ok('browser_get_page_info', { sessionId })).title).toBe('Form Page');

    const closed = await h.ok('browser_close_tab', { sessionId, tabId: second.tab.tabId });
    expect(closed.remainingTabs).toHaveLength(1);
    const gone = await h.call('browser_get_page_info', { sessionId, tabId: second.tab.tabId });
    expect(gone.data.error.code).toBe('TAB_NOT_FOUND');
  });

  it('registers popups opened by the page as new tabs', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/popup') });
    await h.ok('browser_click', { sessionId, target: { role: 'link', name: 'Open in new tab' } });
    let tabs: any[] = [];
    for (let i = 0; i < 20 && tabs.length < 2; i++) {
      tabs = (await h.ok('browser_list_tabs', { sessionId })).tabs;
      if (tabs.length < 2) await new Promise((r) => setTimeout(r, 100));
    }
    expect(tabs).toHaveLength(2);
    const popup = tabs.find((t) => t.openerTabId);
    expect(popup).toBeDefined();
    await h.ok('browser_close_tab', { sessionId, tabId: popup.tabId });
  });

  it('enforces the per-session tab limit', async () => {
    const opened: string[] = [];
    let res;
    for (let i = 0; i < 5; i++) {
      res = await h.call('browser_new_tab', { sessionId });
      if (res.isError) break;
      opened.push(res.data.tab.tabId);
    }
    expect(res!.isError).toBe(true);
    expect(res!.data.error.code).toBe('LIMIT_REACHED');
    for (const t of opened) await h.ok('browser_close_tab', { sessionId, tabId: t });
  });
});

describe('navigation', () => {
  it('navigates, goes back/forward and reloads', async () => {
    const nav = await h.ok('browser_navigate', { sessionId, url: site.url('/') });
    expect(nav).toMatchObject({ status: 200, ok: true, title: 'Fixture Home' });
    await h.ok('browser_navigate', { sessionId, url: site.url('/second') });
    expect((await h.ok('browser_back', { sessionId })).title).toBe('Fixture Home');
    expect((await h.ok('browser_forward', { sessionId })).title).toBe('Second Page');
    expect((await h.ok('browser_reload', { sessionId })).title).toBe('Second Page');
  });

  it('reports HTTP errors and unreachable hosts clearly', async () => {
    const missing = await h.ok('browser_navigate', { sessionId, url: site.url('/nope') });
    expect(missing).toMatchObject({ status: 404, ok: false });
    const dead = await h.call('browser_navigate', { sessionId, url: 'http://127.0.0.1:1/', timeoutMs: 5000 });
    expect(dead.isError).toBe(true);
    expect(dead.data.error.code).toBe('NAVIGATION_FAILED');
  });

  it('errors when there is no history to go back to', async () => {
    const t = await h.ok('browser_new_tab', { sessionId });
    const res = await h.call('browser_back', { sessionId, tabId: t.tab.tabId });
    expect(res.data.error.code).toBe('NAVIGATION_FAILED');
    await h.ok('browser_close_tab', { sessionId, tabId: t.tab.tabId });
  });

  it('waits for conditions instead of sleeping', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/') });
    await h.ok('browser_click', { sessionId, target: { role: 'button', name: 'Show later' } });
    const w = await h.ok('browser_wait', { sessionId, text: 'Appeared later' });
    expect(w.satisfied).toContain('Appeared later');
    await h.ok('browser_wait', { sessionId, target: { selector: '#tip' }, state: 'hidden' });
    await h.ok('browser_wait', { sessionId, urlPattern: '127.0.0.1' });
    const timeout = await h.call('browser_wait', { sessionId, text: 'never appears', timeoutMs: 300 });
    expect(timeout.data.error.code).toBe('TIMEOUT');
    const bad = await h.call('browser_wait', { sessionId, text: 'a', durationMs: 5 });
    expect(bad.isError).toBe(true);
  });

  it('returns page info', async () => {
    const info = await h.ok('browser_get_page_info', { sessionId });
    expect(info).toMatchObject({ title: 'Fixture Home', readyState: 'complete', viewport: { width: 1280, height: 800 } });
  });
});

describe('interaction', () => {
  it('fills, types, selects and checks form fields with user-facing locators', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/form') });
    await h.ok('browser_fill', { sessionId, target: { label: 'Full name' }, value: 'Ada Lovelace' });
    await h.ok('browser_fill', { sessionId, target: { label: 'Email' }, value: 'ada@example.com' });
    await h.ok('browser_fill', { sessionId, target: { placeholder: 'Your name' }, value: 'Ada L.' });
    const typed = await h.ok('browser_type', { sessionId, target: { label: 'Typing field' }, text: 'hello' });
    expect(typed.characters).toBe(5);
    expect(JSON.stringify(typed)).not.toContain('hello'); // typed text never echoed
    expect((await h.ok('browser_get_text', { sessionId, target: { selector: '#keys' } })).text).toBe('5');

    const sel = await h.ok('browser_select_option', { sessionId, target: { label: 'Color' }, labels: ['Green'] });
    expect(sel.selectedValues).toEqual(['g']);
    await h.ok('browser_click', { sessionId, target: { role: 'checkbox', name: 'I agree' } });
    const attrs = await h.ok('browser_get_element_attributes', { sessionId, target: { role: 'checkbox', name: 'I agree' } });
    expect(attrs.checked).toBe(true);

    await h.ok('browser_click', { sessionId, target: { role: 'button', name: 'Send' } });
    await h.ok('browser_wait', { sessionId, urlPattern: '/submit' });
    expect((await h.ok('browser_get_text', { sessionId, target: { role: 'heading' } })).text).toBe('Thanks Ada L.');
    expect((await h.ok('browser_get_text', { sessionId, target: { selector: '#color' } })).text).toBe('g');
  });

  it('presses keys, including Enter to submit', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/form') });
    await h.ok('browser_fill', { sessionId, target: { label: 'Full name' }, value: 'Grace', submit: true });
    await h.ok('browser_wait', { sessionId, urlPattern: '/submit' });
    expect((await h.ok('browser_get_page_info', { sessionId })).title).toBe('Submitted');
    await h.ok('browser_navigate', { sessionId, url: site.url('/form') });
    await h.ok('browser_click', { sessionId, target: { label: 'Typing field' } });
    await h.ok('browser_press_key', { sessionId, key: 'a' });
    await h.ok('browser_press_key', { sessionId, key: 'b' });
    expect((await h.ok('browser_get_text', { sessionId, target: { selector: '#keys' } })).text).toBe('2');
  });

  it('hovers and scrolls', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/') });
    await h.ok('browser_hover', { sessionId, target: { text: 'Hover me' } });
    await h.ok('browser_wait', { sessionId, text: 'Tooltip visible' });
    const down = await h.ok('browser_scroll', { sessionId, direction: 'bottom' });
    expect(down.atBottom).toBe(true);
    const top = await h.ok('browser_scroll', { sessionId, direction: 'top' });
    expect(top.scrollY).toBe(0);
    const into = await h.ok('browser_scroll', { sessionId, target: { selector: '#bottom' } });
    expect(into.scrollY).toBeGreaterThan(0);
  });

  it('handles dialogs according to the configured mode', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/') });
    await h.ok('browser_click', { sessionId, target: { role: 'button', name: 'Confirm' } });
    expect((await h.ok('browser_get_text', { sessionId, target: { selector: '#confirm-result' } })).text).toBe('no');
    await h.ok('browser_handle_dialogs', { sessionId, mode: 'accept' });
    await h.ok('browser_click', { sessionId, target: { role: 'button', name: 'Confirm' } });
    expect((await h.ok('browser_get_text', { sessionId, target: { selector: '#confirm-result' } })).text).toBe('yes');
    const info = await h.ok('browser_get_page_info', { sessionId });
    expect(info.recentDialogs.at(-1)).toMatchObject({ type: 'confirm', message: 'Proceed?', action: 'accepted' });
    await h.ok('browser_handle_dialogs', { sessionId, mode: 'dismiss' });
  });

  it('fails fast and helpfully on missing or ambiguous elements', async () => {
    await h.ok('browser_navigate', { sessionId, url: site.url('/') });
    const missing = await h.call('browser_click', { sessionId, target: { role: 'button', name: 'Does not exist' }, timeoutMs: 500 });
    expect(missing.data.error.code).toBe('ELEMENT_NOT_FOUND');
    expect(missing.data.error.hint).toContain('browser_get_interactive_elements');
    const dup = await h.call('browser_click', { sessionId, target: { testId: 'dup' } });
    expect(dup.data.error.message).toContain('2 elements match');
    await h.ok('browser_click', { sessionId, target: { testId: 'dup', nth: 1 } });
  });
});
