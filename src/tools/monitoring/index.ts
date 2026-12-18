import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { describeConfig } from '../../config/index.js';
import { defineTool, SessionTabFields, toolRegistry, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

export function serverStatus(deps: ToolDeps | Omit<ToolDeps, 'guard'>) {
  return {
    uptimeSeconds: Math.round((Date.now() - deps.startedAt.getTime()) / 1000),
    browser: {
      type: deps.config.browser.type,
      headless: deps.config.browser.headless,
      connected: deps.browsers.isConnected(),
      version: deps.browsers.version() ?? null,
    },
    sessions: deps.sessions.list(),
    capabilities: deps.permissions.summary(),
    executions: deps.execLog.stats(),
  };
}

export function registerMonitoringTools(server: McpServer, deps: ToolDeps): void {
  defineTool(
    server,
    deps,
    {
      name: 'browser_get_logs',
      title: 'Get execution logs',
      category: 'monitoring',
      description:
        'Recent execution records: tool calls (status, duration, session/tab, error), browser lifecycle events and security blocks. Arguments containing user data are redacted.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(500).optional().describe('Default 50'),
        sessionId: z.string().optional(),
        tool: z.string().optional(),
        status: z.enum(['success', 'error', 'denied', 'awaiting_confirmation', 'info']).optional(),
        kind: z.enum(['tool', 'lifecycle', 'security']).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const records = deps.execLog.query({
        limit: args.limit ?? 50,
        ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        ...(args.tool ? { tool: args.tool } : {}),
        ...(args.status ? { status: args.status } : {}),
        ...(args.kind ? { kind: args.kind } : {}),
      });
      return ok({ count: records.length, records });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_console',
      title: 'Get console messages',
      category: 'monitoring',
      description: 'Recent console messages and uncaught page errors from a tab (useful for debugging broken pages).',
      inputSchema: z.object({
        ...SessionTabFields,
        limit: z.number().int().min(1).max(200).optional(),
        types: z.array(z.string()).optional().describe('Filter, e.g. ["error","warning","pageerror"]'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const session = await ctx.session(args.sessionId);
      const tabId = args.tabId ?? session.tabs.activeTabId;
      const tab = tabId ? session.tabs.peek(tabId) : undefined;
      if (!tab) return ok({ messages: [], note: 'No such tab' });
      ctx.track({ tabId: tab.id });
      let messages = tab.console;
      if (args.types?.length) messages = messages.filter((m) => args.types!.includes(m.type));
      return ok({ tabId: tab.id, messages: messages.slice(-(args.limit ?? 50)) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_security_events',
      title: 'Get security events',
      category: 'monitoring',
      description: 'Requests and navigations blocked by the permission policy in a session (destination, method and reason).',
      inputSchema: z.object({ sessionId: SessionTabFields.sessionId, limit: z.number().int().min(1).max(100).optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const session = await ctx.session(args.sessionId);
      return ok({ sessionId: session.id, events: session.violations.slice(-(args.limit ?? 50)) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_server_status',
      title: 'Server status',
      category: 'monitoring',
      description: 'Server health: uptime, browser connection, live sessions, effective permissions, tool categories and execution statistics.',
      inputSchema: z.object({ includeConfig: z.boolean().optional().describe('Include the effective (non-secret) configuration') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const categories: Record<string, string[]> = {};
      for (const t of toolRegistry) (categories[t.category] ??= []).push(t.name);
      return ok({ ...serverStatus(deps), tools: categories, ...(args.includeConfig ? { config: describeConfig(deps.config) } : {}) });
    },
  );
}
