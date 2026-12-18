import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { TargetSchema, buildLocator, describeTarget } from '../../browser/locator.js';
import { WAIT_UNTIL, assertHistoryMoved, guardedNavigation } from '../../browser/navigation.js';
import { BrowserMcpError } from '../../utils/errors.js';
import { defineTool, SessionTabFields, TimeoutField, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

const WaitUntilField = {
  waitUntil: z.enum(WAIT_UNTIL).optional().describe('When to consider navigation finished (default "load")'),
};

export function registerNavigationTools(server: McpServer, deps: ToolDeps): void {
  const navTimeout = deps.config.timeouts.navigationMs;

  defineTool(
    server,
    deps,
    {
      name: 'browser_navigate',
      title: 'Navigate to URL',
      category: 'navigation',
      description: 'Navigate a tab to a URL (validated against the domain policy). Returns final URL, HTTP status and title.',
      inputSchema: z.object({ ...SessionTabFields, url: z.string().min(1).describe('Absolute http(s) URL'), ...WaitUntilField, ...TimeoutField }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      await deps.permissions.assertNavigationUrl(args.url);
      const { session, page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs, navTimeout);
      const result = await guardedNavigation(session, page, deps.permissions, () => page.goto(args.url, { waitUntil: args.waitUntil ?? 'load', timeout }));
      return ok({ ...result });
    },
  );

  for (const [name, title, direction] of [
    ['browser_back', 'Go back', 'back'],
    ['browser_forward', 'Go forward', 'forward'],
  ] as const) {
    defineTool(
      server,
      deps,
      {
        name,
        title,
        category: 'navigation',
        description: `Go ${direction} one entry in the tab's history.`,
        inputSchema: z.object({ ...SessionTabFields, ...WaitUntilField, ...TimeoutField }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      async (args, ctx) => {
        deps.permissions.assert('navigate');
        const { session, page } = await ctx.resolve(args);
        const before = page.url();
        const opts = { waitUntil: args.waitUntil ?? 'load', timeout: ctx.timeout(args.timeoutMs, navTimeout) } as const;
        const result = await guardedNavigation(session, page, deps.permissions, async () => {
          const res = direction === 'back' ? await page.goBack(opts) : await page.goForward(opts);
          assertHistoryMoved(res, page, before, direction);
          return res;
        });
        return ok({ ...result, previousUrl: before });
      },
    );
  }

  defineTool(
    server,
    deps,
    {
      name: 'browser_reload',
      title: 'Reload page',
      category: 'navigation',
      description: 'Reload the current page of a tab.',
      inputSchema: z.object({ ...SessionTabFields, ...WaitUntilField, ...TimeoutField }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      deps.permissions.assert('navigate');
      const { session, page } = await ctx.resolve(args);
      const result = await guardedNavigation(session, page, deps.permissions, () =>
        page.reload({ waitUntil: args.waitUntil ?? 'load', timeout: ctx.timeout(args.timeoutMs, navTimeout) }),
      );
      return ok({ ...result });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_wait',
      title: 'Wait for condition',
      category: 'navigation',
      description:
        'Wait for a condition instead of sleeping: an element state (target + state), visible text, a URL pattern, or a load state. ' +
        'A fixed "durationMs" pause is available as a last resort only.',
      inputSchema: z
        .object({
          ...SessionTabFields,
          target: TargetSchema.optional().describe('Element to wait for'),
          state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional().describe('Element state to wait for (default "visible")'),
          text: z.string().min(1).optional().describe('Wait until this text is visible on the page'),
          urlPattern: z.string().min(1).optional().describe('Wait until the URL matches: glob ("**/dashboard") or a substring'),
          loadState: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
          durationMs: z.number().int().min(1).max(30_000).optional().describe('Fixed pause; prefer the conditions above'),
          ...TimeoutField,
        })
        .refine((a) => [a.target, a.text, a.urlPattern, a.loadState, a.durationMs].filter((v) => v !== undefined).length === 1, {
          message: 'Specify exactly one of: target, text, urlPattern, loadState, durationMs',
        }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const started = Date.now();
      let condition: string;
      if (args.target) {
        const state = args.state ?? 'visible';
        await buildLocator(page, args.target).first().waitFor({ state, timeout });
        condition = `${describeTarget(args.target)} is ${state}`;
      } else if (args.text) {
        await page.getByText(args.text).first().waitFor({ state: 'visible', timeout });
        condition = `text ${JSON.stringify(args.text)} visible`;
      } else if (args.urlPattern) {
        const pattern = args.urlPattern;
        await page.waitForURL(pattern.includes('*') ? pattern : (u) => u.href.includes(pattern), { timeout, waitUntil: 'commit' });
        condition = `URL matches ${JSON.stringify(pattern)}`;
      } else if (args.loadState) {
        await page.waitForLoadState(args.loadState, { timeout });
        condition = `load state ${args.loadState}`;
      } else if (args.durationMs) {
        await page.waitForTimeout(Math.min(args.durationMs, timeout || args.durationMs));
        condition = `paused ${args.durationMs}ms`;
      } else {
        throw new BrowserMcpError('INVALID_INPUT', 'No wait condition given');
      }
      return ok({ satisfied: condition, waitedMs: Date.now() - started, url: page.url() });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_page_info',
      title: 'Get page info',
      category: 'navigation',
      description: 'Get URL, title, ready state, viewport, scroll position and size of the page in a tab, plus recent dialogs.',
      inputSchema: z.object(SessionTabFields),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { session, tab, page } = await ctx.resolve(args);
      const metrics = await page
        .evaluate(() => ({
          readyState: document.readyState,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
          lang: document.documentElement.lang || undefined,
        }))
        .catch(() => undefined);
      return ok({
        sessionId: session.id,
        tabId: tab.id,
        url: page.url(),
        title: await page.title(),
        viewport: page.viewportSize(),
        ...(metrics ?? {}),
        recentDialogs: tab.dialogs.slice(-5),
        tabCount: session.tabs.size,
      });
    },
  );
}
