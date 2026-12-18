import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../helpers/fixture-server.js';
import { createHarness, type Harness, type HarnessOptions } from '../helpers/harness.js';

let site: FixtureServer;
beforeAll(async () => {
  site = await startFixtureServer();
});
afterAll(async () => {
  await site?.close();
});

/** Run a block against a dedicated server instance with its own configuration. */
async function withHarness(opts: HarnessOptions, fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await createHarness(opts);
  try {
    await fn(h);
  } finally {
    await h.close();
  }
}

describe('domain policy', () => {
  it('blocks localhost by default (secure default) before launching anything', async () => {
    await withHarness({ config: { permissions: { domains: { allowLocalhost: false } } } }, async (h) => {
      const res = await h.call('browser_navigate', { url: site.url('/') });
      expect(res.isError).toBe(true);
      expect(res.data.error.code).toBe('PERMISSION_DENIED');
      expect(res.data.error.message).toMatch(/localhost|loopback/);
      expect(h.app.browsers.isConnected()).toBe(false);
      expect(h.app.execLog.query({ status: 'denied' })).toHaveLength(1);
    });
  });

  it('enforces the allow list, including on redirects and page-initiated navigation', async () => {
    const port = new URL(site.url()).port;
    await withHarness({ config: { permissions: { domains: { allowLocalhost: true, allowedDomains: ['127.0.0.1'] } } } }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/') });
      const direct = await h.call('browser_navigate', { url: `http://localhost:${port}/` });
      expect(direct.data.error.code).toBe('PERMISSION_DENIED');

      // Allowed URL that redirects to a non-allowed host.
      const redirected = await h.call('browser_navigate', { url: site.url(`/redirect?to=${encodeURIComponent(`http://localhost:${port}/second`)}`) });
      expect(redirected.isError).toBe(true);
      expect(redirected.data.error.code).toBe('PERMISSION_DENIED');
      expect(redirected.data.error.message).toContain('redirect from');
      const info = await h.ok('browser_get_page_info');
      expect(info.url).not.toContain('localhost');
      // The forbidden hop was never requested from the server.
      expect(site.requests.filter((r) => r.path === '/second')).toHaveLength(0);

      // Redirects that stay within policy still work (incl. cookies set by the hop).
      const allowed = await h.ok('browser_navigate', { url: site.url('/redirect?to=/second') });
      expect(allowed).toMatchObject({ title: 'Second Page', status: 200 });

      const events = await h.ok('browser_get_security_events');
      expect(events.events.some((e: any) => e.type === 'navigation_blocked')).toBe(true);
    });
  });

  it('blocks listed domains even when other access is allowed', async () => {
    await withHarness({ config: { permissions: { domains: { allowLocalhost: true, blockedDomains: ['127.0.0.1'] } } } }, async (h) => {
      const res = await h.call('browser_create_session', { url: site.url('/') });
      expect(res.data.error.code).toBe('PERMISSION_DENIED');
      expect(res.data.error.message).toContain('blocked by pattern');
    });
  });
});

describe('read-only mode', () => {
  it('allows navigation, inspection and screenshots but refuses interaction', async () => {
    await withHarness({ config: { permissions: { readOnly: true } } }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/form') });
      await h.ok('browser_get_text');
      await h.ok('browser_screenshot', { inline: false });
      await h.ok('browser_hover', { target: { role: 'button', name: 'Send' } });
      await h.ok('browser_scroll', { direction: 'down' });
      for (const [tool, args] of [
        ['browser_click', { target: { role: 'button', name: 'Send' } }],
        ['browser_fill', { target: { label: 'Full name' }, value: 'x' }],
        ['browser_type', { target: { label: 'Full name' }, text: 'x' }],
        ['browser_select_option', { target: { label: 'Color' }, values: ['g'] }],
        ['browser_press_key', { key: 'Enter' }],
        ['browser_evaluate', { script: '1' }],
        ['browser_delete_auth_state', { profile: 'x' }],
      ] as const) {
        const res = await h.call(tool, args);
        expect(res.isError, tool).toBe(true);
        expect(res.data.error.code, tool).toBe('PERMISSION_DENIED');
        expect(res.data.error.message, tool).toContain('read-only');
      }
    });
  });
});

describe('form submission policy', () => {
  it('refuses submit buttons and Enter-to-submit, and blocks form posts at the network layer', async () => {
    await withHarness({ config: { permissions: { allowFormSubmission: false } } }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/form') });
      await h.ok('browser_fill', { target: { label: 'Full name' }, value: 'Ada' }); // filling is fine
      await h.ok('browser_click', { target: { role: 'button', name: 'Not a submit' } }); // non-submit buttons are fine

      const click = await h.call('browser_click', { target: { role: 'button', name: 'Send' } });
      expect(click.data.error.code).toBe('PERMISSION_DENIED');
      expect(click.data.error.hint).toContain('allowFormSubmission');
      const enter = await h.call('browser_fill', { target: { label: 'Full name' }, value: 'Ada', submit: true });
      expect(enter.data.error.code).toBe('PERMISSION_DENIED');
      const key = await h.call('browser_press_key', { target: { label: 'Full name' }, key: 'Enter' });
      expect(key.data.error.code).toBe('PERMISSION_DENIED');

      // Even a forced submission (bypassing tool checks) never reaches the server.
      const session = h.app.sessions.all()[0]!;
      await session.tabs.get().page.evaluate(() => (document.getElementById('f') as HTMLFormElement).submit()).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      expect(site.requests.some((r) => r.method === 'POST')).toBe(false);
      expect(session.violations.some((v) => v.type === 'form_post_blocked')).toBe(true);
    });
  });
});

describe('capability switches', () => {
  it('refuses screenshots, HTML and auth state when disabled', async () => {
    await withHarness({ config: { permissions: { allowScreenshots: false, allowHtmlAccess: false, allowAuthStateManagement: false } } }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/') });
      for (const tool of ['browser_screenshot', 'browser_get_html', 'browser_list_auth_states']) {
        expect((await h.call(tool)).data.error.code, tool).toBe('PERMISSION_DENIED');
      }
    });
  });

  it('disables JavaScript execution by default', async () => {
    await withHarness({}, async (h) => {
      const res = await h.call('browser_evaluate', { script: 'document.title' });
      expect(res.data.error.code).toBe('PERMISSION_DENIED');
      expect(res.data.error.hint).toContain('allowJavaScriptExecution');
    });
  });

  it('blocks downloads by default and saves them when enabled', async () => {
    await withHarness({}, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/download-page') });
      await h.ok('browser_click', { target: { role: 'link', name: 'Get file' } });
      await expect.poll(async () => (await h.ok('browser_list_downloads')).downloads.length, { timeout: 15_000 }).toBe(1);
      expect((await h.ok('browser_list_downloads')).downloads[0]).toMatchObject({ status: 'blocked', suggestedFilename: 'report.txt' });
    });
    await withHarness({ config: { permissions: { allowDownloads: true } } }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/download-page') });
      await h.ok('browser_click', { target: { role: 'link', name: 'Get file' } });
      await expect.poll(async () => (await h.ok('browser_list_downloads')).downloads.length, { timeout: 15_000 }).toBe(1);
      const d = (await h.ok('browser_list_downloads')).downloads[0];
      expect(d.status).toBe('saved');
      expect(path.basename(d.savedPath)).toMatch(/report\.txt$/);
    });
  });

  it('only uploads files from configured upload directories', async () => {
    await withHarness({ config: { permissions: { allowUploads: true, sensitiveActions: { confirmation: 'allow' } } } }, async (h) => {
      await writeFile(path.join(h.dir, 'uploads', 'doc.txt'), 'upload me');
      await writeFile(path.join(h.dir, 'outside.txt'), 'secret');
      await h.ok('browser_navigate', { url: site.url('/form') });
      const okRes = await h.ok('browser_upload_file', { target: { label: 'Attachment' }, files: ['doc.txt'] });
      expect(okRes.uploaded).toEqual(['doc.txt']);
      const attrs = await h.ok('browser_get_element_attributes', { target: { label: 'Attachment' } });
      expect(attrs.attributes['(current value)']).toContain('doc.txt');

      for (const f of ['../outside.txt', path.join(h.dir, 'outside.txt')]) {
        const bad = await h.call('browser_upload_file', { target: { label: 'Attachment' }, files: [f] });
        expect(bad.data.error.code, f).toBe('PERMISSION_DENIED');
      }
    });
  });
});

describe('sensitive action confirmation', () => {
  const evalConfig = { permissions: { allowJavaScriptExecution: true } } as const;

  it('refuses when the client cannot ask the human', async () => {
    await withHarness({ config: evalConfig }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/') });
      const res = await h.call('browser_evaluate', { script: 'document.title' });
      expect(res.data.error.code).toBe('CONFIRMATION_DENIED');
      expect(res.data.error.message).toContain('does not support elicitation');
    });
  });

  it('asks the human on a 2025-era connection (accept and decline)', async () => {
    let answer: 'accept' | 'decline' = 'accept';
    const prompts: string[] = [];
    const elicit = (message: string) => {
      prompts.push(message);
      return answer === 'accept' ? { action: 'accept' as const, content: { confirm: true } } : { action: 'decline' as const };
    };
    await withHarness({ config: evalConfig, era: 'legacy', elicit }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/') });
      const res = await h.ok('browser_evaluate', { script: 'document.title' });
      expect(res.result).toBe('"Fixture Home"');
      expect(prompts[0]).toContain('document.title');
      answer = 'decline';
      const denied = await h.call('browser_evaluate', { script: 'document.title' });
      expect(denied.data.error.code).toBe('CONFIRMATION_DENIED');
    });
  });

  it('asks the human on a 2026-07-28 connection via input_required (accept and decline)', async () => {
    let answer: 'accept' | 'decline' = 'accept';
    let asked = 0;
    const elicit = () => {
      asked++;
      return answer === 'accept' ? { action: 'accept' as const, content: { confirm: true } } : { action: 'decline' as const };
    };
    await withHarness({ config: evalConfig, era: 'modern', elicit }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/') });
      const res = await h.ok('browser_evaluate', { script: '[1,2,3].length' });
      expect(res.result).toBe('3');
      expect(asked).toBe(1);
      expect(h.app.execLog.query({ status: 'awaiting_confirmation' })).toHaveLength(1);
      answer = 'decline';
      const denied = await h.call('browser_evaluate', { script: '1' });
      expect(denied.data.error.code).toBe('CONFIRMATION_DENIED');
    });
  });

  it('applies "deny" and "allow" operator policies without asking', async () => {
    let asked = 0;
    const elicit = () => {
      asked++;
      return { action: 'accept' as const, content: { confirm: true } };
    };
    await withHarness({ config: { permissions: { allowJavaScriptExecution: true, sensitiveActions: { confirmation: 'deny' } } }, elicit }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/') });
      expect((await h.call('browser_evaluate', { script: '1' })).data.error.code).toBe('CONFIRMATION_DENIED');
    });
    await withHarness({ config: { permissions: { allowJavaScriptExecution: true, sensitiveActions: { confirmation: 'allow' } } }, elicit }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/') });
      expect((await h.ok('browser_evaluate', { script: '2+2' })).result).toBe('4');
    });
    expect(asked).toBe(0);
  });

  it('can require confirmation for form submission', async () => {
    const elicit = () => ({ action: 'decline' as const });
    await withHarness({ config: { permissions: { sensitiveActions: { requireConfirmation: ['submit'] } } }, elicit }, async (h) => {
      await h.ok('browser_navigate', { url: site.url('/form') });
      await h.ok('browser_click', { target: { role: 'button', name: 'Not a submit' } });
      const res = await h.call('browser_click', { target: { role: 'button', name: 'Send' } });
      expect(res.data.error.code).toBe('CONFIRMATION_DENIED');
    });
  });
});

describe('execution logs', () => {
  it('records tool calls with session, tab, status and duration, without secrets', async () => {
    await withHarness({}, async (h) => {
      const sid = (await h.ok('browser_create_session', { url: site.url('/form') })).session.sessionId;
      await h.ok('browser_fill', { sessionId: sid, target: { label: 'Password' }, value: 'TopSecret!' });
      await h.call('browser_click', { sessionId: sid, target: { text: 'missing' }, timeoutMs: 200 });
      const logs = await h.ok('browser_get_logs', { sessionId: sid, kind: 'tool' });
      const fill = logs.records.find((r: any) => r.tool === 'browser_fill');
      expect(fill).toMatchObject({ status: 'success', sessionId: sid, tabId: 't1' });
      expect(typeof fill.durationMs).toBe('number');
      expect(fill.details.args.value).toBe('[REDACTED]');
      const failed = logs.records.find((r: any) => r.tool === 'browser_click');
      expect(failed).toMatchObject({ status: 'error', error: { code: 'ELEMENT_NOT_FOUND' } });
      expect(JSON.stringify(logs)).not.toContain('TopSecret');
      const recent = await h.client.readResource({ uri: 'browser://logs/recent' });
      expect((recent.contents[0] as any).text).not.toContain('TopSecret');
    });
  });
});
