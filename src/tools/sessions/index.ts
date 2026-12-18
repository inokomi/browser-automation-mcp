import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { guardedNavigation } from '../../browser/navigation.js';
import { defineTool, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

const ProfileName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'letters, digits, ".", "_" or "-"');

export function registerSessionTools(server: McpServer, deps: ToolDeps): void {
  defineTool(
    server,
    deps,
    {
      name: 'browser_create_session',
      title: 'Create browser session',
      category: 'sessions',
      description:
        'Create an isolated browser session (own cookies, storage and tabs) that persists across tool calls until closed or idle-expired. ' +
        'Optionally restore a saved login with authProfile, or use persistentProfile for an on-disk browser profile. Opens one tab, optionally at "url".',
      inputSchema: z.object({
        name: z.string().max(64).optional().describe('Friendly label for the session'),
        authProfile: ProfileName.optional().describe('Saved authentication state to load (see browser_list_auth_states)'),
        persistentProfile: ProfileName.optional().describe('Persistent on-disk browser profile name (keeps all browser data between runs)'),
        viewport: z.object({ width: z.number().int().min(200).max(7680), height: z.number().int().min(200).max(4320) }).optional(),
        url: z.string().optional().describe('Navigate the first tab here after creation'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      // Validate the URL before spending a browser launch on it.
      if (args.url) await deps.permissions.assertNavigationUrl(args.url);
      const session = await deps.sessions.create({
        ...(args.name ? { name: args.name } : {}),
        ...(args.authProfile ? { authProfile: args.authProfile } : {}),
        ...(args.persistentProfile ? { persistentProfile: args.persistentProfile } : {}),
        ...(args.viewport ? { viewport: args.viewport } : {}),
      });
      ctx.track({ sessionId: session.id });
      const tab = session.tabs.get();
      let navigation: Record<string, unknown> | undefined;
      if (args.url) {
        const url = args.url;
        navigation = { ...(await guardedNavigation(session, tab.page, deps.permissions, () => tab.page.goto(url, { timeout: deps.config.timeouts.navigationMs }))) };
      }
      return ok({ session: session.info(), tabs: await session.tabs.list(), ...(navigation ? { navigation } : {}) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_list_sessions',
      title: 'List browser sessions',
      category: 'sessions',
      description: 'List all live browser sessions with their tab counts, active tab and idle expiry.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ok({ sessions: deps.sessions.list(), maxSessions: deps.config.sessions.maxSessions }),
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_session',
      title: 'Get browser session',
      category: 'sessions',
      description: 'Get details of one session, including all its tabs (URL and title).',
      inputSchema: z.object({ sessionId: z.string().min(1).optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const session = args.sessionId ? deps.sessions.get(args.sessionId) : await ctx.session();
      ctx.track({ sessionId: session.id });
      session.touch();
      return ok({ session: session.info(), tabs: await session.tabs.list() });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_close_session',
      title: 'Close browser session',
      category: 'sessions',
      description: 'Close a session and all its tabs. Unsaved login state is discarded (save it first with browser_save_auth_state).',
      inputSchema: z.object({ sessionId: z.string().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      ctx.track({ sessionId: args.sessionId });
      await deps.sessions.close(args.sessionId, 'requested');
      return ok({ closed: args.sessionId, remainingSessions: deps.sessions.size });
    },
  );
}
