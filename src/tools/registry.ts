import {
  isInputRequiredResult,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import type { Page } from 'playwright';
import { z } from 'zod';
import type { BrowserManager } from '../browser/browser-manager.js';
import type { BrowserSession } from '../browser/session.js';
import type { SessionManager } from '../browser/session-manager.js';
import type { Tab } from '../browser/tab-manager.js';
import type { Config } from '../config/index.js';
import type { SensitiveAction } from '../config/permissions.js';
import type { ExecutionLog } from '../logging/execution-log.js';
import { sanitizeArgs, type Logger } from '../logging/logger.js';
import type { PermissionManager } from '../security/permission-manager.js';
import type { SensitiveActionGuard } from '../security/sensitive-action-guard.js';
import { BrowserMcpError, toBrowserMcpError } from '../utils/errors.js';
import { fail } from './results.js';

/** Shared, transport-independent services. One instance per server process. */
export interface CoreServices {
  config: Config;
  browsers: BrowserManager;
  sessions: SessionManager;
  permissions: PermissionManager;
  logger: Logger;
  execLog: ExecutionLog;
  startedAt: Date;
}

/** Services plus per-connection pieces (the confirmation guard talks to one client). */
export interface ToolDeps extends CoreServices {
  guard: SensitiveActionGuard;
}

export type ToolCategory = 'sessions' | 'tabs' | 'navigation' | 'interaction' | 'inspection' | 'screenshots' | 'authentication' | 'monitoring';

export type ToolOutput = CallToolResult | InputRequiredResult;

export interface Resolved {
  session: BrowserSession;
  tab: Tab;
  page: Page;
}

export interface ToolContext {
  deps: ToolDeps;
  mcp: ServerContext;
  /** Resolve the target session (auto-creating a default one if allowed) and tab. */
  resolve(args: { sessionId?: string | undefined; tabId?: string | undefined }): Promise<Resolved>;
  /** Resolve just the session. */
  session(sessionId?: string): Promise<BrowserSession>;
  /** Record ids for logging when the handler resolves them itself. */
  track(ids: { sessionId?: string | undefined; tabId?: string | undefined }): void;
  /** Clamp a requested timeout to the configured bounds. */
  timeout(ms?: number, fallback?: number): number;
  /**
   * Require confirmation for a sensitive action. Returns an input_required result the
   * handler must return as-is, or undefined when the action may proceed.
   */
  confirm(action: SensitiveAction, message: string): Promise<InputRequiredResult | undefined>;
}

export interface ToolDefinition<S extends z.ZodObject> {
  name: string;
  title: string;
  description: string;
  category: ToolCategory;
  inputSchema: S;
  annotations?: ToolAnnotations;
}

/** Fields every session/tab-scoped tool accepts. */
export const SessionTabFields = {
  sessionId: z.string().min(1).optional().describe('Session id (from browser_create_session). Optional when exactly one session exists.'),
  tabId: z.string().min(1).optional().describe('Tab id (from browser_list_tabs). Defaults to the active tab.'),
};
export const TimeoutField = {
  timeoutMs: z.number().int().min(0).optional().describe('Timeout in milliseconds (bounded by server configuration)'),
};

export const toolRegistry: Array<{ name: string; title: string; category: ToolCategory; description: string }> = [];

/**
 * Register a tool with uniform cross-cutting behavior: argument sanitizing for logs,
 * timing, execution records, and conversion of every failure into a tool error result
 * (one failing browser operation never takes the server down).
 */
export function defineTool<S extends z.ZodObject>(
  server: McpServer,
  deps: ToolDeps,
  def: ToolDefinition<S>,
  handler: (args: z.output<S>, ctx: ToolContext) => Promise<ToolOutput>,
): void {
  if (!toolRegistry.some((t) => t.name === def.name)) {
    toolRegistry.push({ name: def.name, title: def.title, category: def.category, description: def.description });
  }
  server.registerTool(
    def.name,
    {
      title: def.title,
      description: def.description,
      inputSchema: def.inputSchema,
      ...(def.annotations ? { annotations: { title: def.title, ...def.annotations } } : {}),
      _meta: { category: def.category },
    },
    (async (args: z.output<S>, mcp: ServerContext): Promise<ToolOutput> => {
      const started = performance.now();
      const ids: { sessionId?: string | undefined; tabId?: string | undefined } = {};
      const track = (next: typeof ids) => {
        if (next.sessionId) ids.sessionId = next.sessionId;
        if (next.tabId) ids.tabId = next.tabId;
      };
      const { config } = deps;
      const ctx: ToolContext = {
        deps,
        mcp,
        track,
        async session(sessionId) {
          const s = await deps.sessions.resolve(sessionId);
          track({ sessionId: s.id });
          return s;
        },
        async resolve({ sessionId, tabId }) {
          const session = await deps.sessions.resolve(sessionId);
          track({ sessionId: session.id });
          const tab = session.tabs.get(tabId);
          track({ tabId: tab.id });
          return { session, tab, page: tab.page };
        },
        timeout(ms, fallback = config.timeouts.defaultMs) {
          return Math.min(ms ?? fallback, config.timeouts.maxMs);
        },
        async confirm(action, message) {
          const outcome = await deps.guard.confirm(mcp, action, message);
          if (outcome.kind === 'input_required') return outcome.result;
          deps.execLog.add({ kind: 'security', status: 'info', event: 'sensitive_action_authorized', tool: def.name, ...ids, details: { action, via: outcome.via } });
          return undefined;
        },
      };

      const logArgs = sanitizeArgs(args);
      deps.logger.debug({ event: 'tool_start', tool: def.name, args: logArgs }, 'tool start');
      try {
        const result = await handler(args, ctx);
        const durationMs = Math.round(performance.now() - started);
        const awaiting = isInputRequiredResult(result);
        const status = awaiting ? 'awaiting_confirmation' : 'success';
        deps.logger.info({ event: 'tool_call', tool: def.name, ...ids, status, durationMs }, `${def.name} ${status}`);
        deps.execLog.add({ kind: 'tool', tool: def.name, status, durationMs, ...ids, details: { args: logArgs } });
        return result;
      } catch (err) {
        const e = toBrowserMcpError(err);
        const durationMs = Math.round(performance.now() - started);
        const status = e.code === 'PERMISSION_DENIED' || e.code === 'CONFIRMATION_DENIED' ? 'denied' : 'error';
        const level = e.code === 'INTERNAL_ERROR' || e.code === 'BROWSER_ERROR' ? 'error' : 'warn';
        deps.logger[level]({ event: 'tool_call', tool: def.name, ...ids, status, durationMs, code: e.code, err: e.message }, `${def.name} ${status}`);
        deps.execLog.add({ kind: 'tool', tool: def.name, status, durationMs, ...ids, error: { code: e.code, message: e.message }, details: { args: logArgs } });
        return fail(e);
      }
    }) as never,
  );
}

export function assertNever(x: never): never {
  throw new BrowserMcpError('INTERNAL_ERROR', `Unexpected value ${String(x)}`);
}
