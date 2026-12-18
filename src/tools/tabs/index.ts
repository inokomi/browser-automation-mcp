import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { guardedNavigation } from '../../browser/navigation.js';
import { defineTool, SessionTabFields, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

const SessionField = { sessionId: SessionTabFields.sessionId };

export function registerTabTools(server: McpServer, deps: ToolDeps): void {
  defineTool(
    server,
    deps,
    {
      name: 'browser_new_tab',
      title: 'Open new tab',
      category: 'tabs',
      description: 'Open a new tab in a session (it becomes the active tab), optionally navigating it to a URL.',
      inputSchema: z.object({ ...SessionField, url: z.string().optional().describe('URL to open in the new tab') }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      if (args.url) await deps.permissions.assertNavigationUrl(args.url);
      const session = await ctx.session(args.sessionId);
      const tab = await session.tabs.create();
      ctx.track({ tabId: tab.id });
      const url = args.url;
      const navigation = url
        ? await guardedNavigation(session, tab.page, deps.permissions, () => tab.page.goto(url, { timeout: deps.config.timeouts.navigationMs }))
        : undefined;
      return ok({ tab: await session.tabs.info(tab), tabCount: session.tabs.size, ...(navigation ? { navigation } : {}) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_list_tabs',
      title: 'List tabs',
      category: 'tabs',
      description: 'List the open tabs of a session with their ids, URLs, titles and which one is active. Includes popups opened by pages.',
      inputSchema: z.object(SessionField),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const session = await ctx.session(args.sessionId);
      await session.tabs.settle();
      return ok({ sessionId: session.id, activeTabId: session.tabs.activeTabId ?? null, tabs: await session.tabs.list() });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_active_tab',
      title: 'Get active tab',
      category: 'tabs',
      description: 'Return the id, URL and title of the active tab of a session.',
      inputSchema: z.object(SessionField),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { session, tab } = await ctx.resolve({ sessionId: args.sessionId });
      return ok({ sessionId: session.id, tab: await session.tabs.info(tab) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_switch_tab',
      title: 'Switch tab',
      category: 'tabs',
      description: 'Make a tab the active tab. Tools called without tabId act on the active tab.',
      inputSchema: z.object({ ...SessionField, tabId: z.string().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const session = await ctx.session(args.sessionId);
      const tab = await session.tabs.activate(args.tabId);
      ctx.track({ tabId: tab.id });
      return ok({ activeTab: await session.tabs.info(tab) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_close_tab',
      title: 'Close tab',
      category: 'tabs',
      description: 'Close one tab. Other tabs are unaffected; if it was active, the most recent remaining tab becomes active.',
      inputSchema: z.object({ ...SessionField, tabId: z.string().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const session = await ctx.session(args.sessionId);
      ctx.track({ tabId: args.tabId });
      await session.tabs.close(args.tabId);
      return ok({ closed: args.tabId, activeTabId: session.tabs.activeTabId ?? null, remainingTabs: await session.tabs.list() });
    },
  );
}
