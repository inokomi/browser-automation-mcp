import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { defineTool, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

const Profile = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'letters, digits, ".", "_" or "-" (max 64)');

export function registerAuthTools(server: McpServer, deps: ToolDeps): void {
  const store = deps.sessions.authStore;

  defineTool(
    server,
    deps,
    {
      name: 'browser_save_auth_state',
      title: 'Save authentication state',
      category: 'authentication',
      description:
        'Save the session\'s cookies and localStorage (Playwright storage state) under a profile name, so later sessions can start logged in ' +
        '(browser_create_session with authProfile). Log in through normal page interaction first; the user should complete MFA/CAPTCHA themselves. ' +
        'Secrets are written only to the server\'s auth storage directory and never returned.',
      inputSchema: z.object({
        sessionId: z.string().min(1).optional(),
        profile: Profile,
        includeIndexedDb: z.boolean().optional().describe('Also save IndexedDB (some apps keep tokens there)'),
        overwrite: z.boolean().optional().describe('Replace an existing profile (default false)'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      deps.permissions.assert('auth_state_read', 'auth_state_write');
      const session = await ctx.session(args.sessionId);
      const exists = await store.exists(args.profile);
      if (exists && !args.overwrite) {
        return ok({ saved: false, reason: `Profile "${args.profile}" already exists; pass overwrite: true to replace it.` });
      }
      const pending = await ctx.confirm('save_auth_state', `Save the login state (cookies, local storage) of session ${session.id} as profile "${args.profile}"${exists ? ' (replacing the existing one)' : ''}.`);
      if (pending) return pending;
      const summary = await store.save(session.context, args.profile, Boolean(args.includeIndexedDb));
      return ok({ saved: true, ...summary });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_list_auth_states',
      title: 'List authentication states',
      category: 'authentication',
      description: 'List saved authentication profiles with cookie counts and domains (never cookie values).',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      deps.permissions.assert('auth_state_read');
      return ok({ profiles: await store.list() });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_delete_auth_state',
      title: 'Delete authentication state',
      category: 'authentication',
      description: 'Delete a saved authentication profile (logs future sessions out of it). Requires confirmation by default.',
      inputSchema: z.object({ profile: Profile }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      deps.permissions.assert('auth_state_write');
      await store.require(args.profile);
      const pending = await ctx.confirm('delete_auth_state', `Delete the saved login profile "${args.profile}".`);
      if (pending) return pending;
      await store.delete(args.profile);
      return ok({ deleted: args.profile });
    },
  );
}
