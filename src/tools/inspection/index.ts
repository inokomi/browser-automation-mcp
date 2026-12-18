import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { getElementDetails, getInteractiveElements } from '../../browser/dom-inspector.js';
import { TargetSchema, describeTarget, resolveSingle } from '../../browser/locator.js';
import { normalizeWhitespace, truncate } from '../../utils/text.js';
import { defineTool, SessionTabFields, TimeoutField, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

const MaxChars = (max: number) => z.number().int().min(100).max(max).optional().describe(`Maximum characters to return (server cap ${max})`);

export function registerInspectionTools(server: McpServer, deps: ToolDeps): void {
  const out = deps.config.output;

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_text',
      title: 'Get visible text',
      category: 'inspection',
      description: 'Extract the visible text of the page or of one element (as rendered, whitespace-normalized, truncated to a limit).',
      inputSchema: z.object({ ...SessionTabFields, target: TargetSchema.optional(), maxChars: MaxChars(out.maxTextChars), ...TimeoutField }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { page } = await ctx.resolve(args);
      const loc = args.target ? await resolveSingle(page, args.target, ctx.timeout(args.timeoutMs)) : page.locator('body');
      const raw = await loc.innerText({ timeout: ctx.timeout(args.timeoutMs) });
      const text = truncate(normalizeWhitespace(raw), Math.min(args.maxChars ?? out.maxTextChars, out.maxTextChars));
      return ok({ url: page.url(), ...(args.target ? { target: describeTarget(args.target) } : {}), text: text.text, truncated: text.truncated, totalChars: text.totalChars });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_html',
      title: 'Get HTML',
      category: 'inspection',
      description:
        'Return raw HTML of the page or one element. Only use when structured tools are insufficient: output is large and truncated. ' +
        'Prefer browser_snapshot, browser_get_interactive_elements or browser_get_text.',
      inputSchema: z.object({
        ...SessionTabFields,
        target: TargetSchema.optional(),
        outer: z.boolean().optional().describe('Include the element itself (outerHTML). Default true'),
        stripScripts: z.boolean().optional().describe('Remove <script>/<style>/<svg> contents to save space. Default true'),
        maxChars: MaxChars(out.maxHtmlChars),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      deps.permissions.assert('html');
      const { page } = await ctx.resolve(args);
      const loc = args.target ? await resolveSingle(page, args.target, ctx.timeout(args.timeoutMs)) : page.locator('html');
      let html = args.outer === false ? await loc.innerHTML({ timeout: ctx.timeout(args.timeoutMs) }) : await loc.evaluate((el) => el.outerHTML);
      if (args.stripScripts !== false) {
        html = html
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script>…</script>')
          .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style>…</style>')
          .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '<svg>…</svg>');
      }
      // Never hand back typed password values that a page reflected into the DOM.
      html = html.replace(/(<input\b[^>]*type=["']?password["']?[^>]*\bvalue=)(["'])[^"']*\2/gi, '$1$2[redacted]$2');
      const t = truncate(html, Math.min(args.maxChars ?? out.maxHtmlChars, out.maxHtmlChars));
      return ok({ url: page.url(), html: t.text, truncated: t.truncated, totalChars: t.totalChars });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_interactive_elements',
      title: 'List interactive elements',
      category: 'inspection',
      description:
        'List visible interactive elements (links, buttons, inputs, selects, ARIA widgets) with role, accessible name, state and a ready-to-use "locator" ' +
        'object for the interaction tools. Best first step before clicking or filling.',
      inputSchema: z.object({
        ...SessionTabFields,
        within: TargetSchema.optional().describe('Only inspect inside this element (e.g. a form or dialog)'),
        limit: z.number().int().min(1).max(out.maxElements).optional(),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { page } = await ctx.resolve(args);
      const scope = args.within ? await resolveSingle(page, args.within, ctx.timeout(args.timeoutMs)) : undefined;
      const limit = Math.min(args.limit ?? out.maxElements, out.maxElements);
      const { elements, total } = await getInteractiveElements(page, scope, limit);
      return ok({ url: page.url(), count: elements.length, totalVisible: total, truncated: total > elements.length, elements });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_get_element_attributes',
      title: 'Get element attributes',
      category: 'inspection',
      description: 'Get an element\'s tag, attributes, text, visibility, enabled/editable/checked state and bounding box. Password values are redacted.',
      inputSchema: z.object({ ...SessionTabFields, target: TargetSchema, ...TimeoutField }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { page } = await ctx.resolve(args);
      const loc = await resolveSingle(page, args.target, ctx.timeout(args.timeoutMs));
      const details = await getElementDetails(loc, 2_000);
      return ok({ target: describeTarget(args.target), ...details });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_snapshot',
      title: 'Accessibility snapshot',
      category: 'inspection',
      description:
        'Return the accessibility tree (ARIA snapshot, YAML-like) of the page or an element: roles, names and states as assistive technology sees them. ' +
        'Compact and well suited to understanding page structure; role/name pairs map directly to {role, name} targets.',
      inputSchema: z.object({ ...SessionTabFields, target: TargetSchema.optional(), maxChars: MaxChars(out.maxTextChars), ...TimeoutField }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { page } = await ctx.resolve(args);
      const loc = args.target ? await resolveSingle(page, args.target, ctx.timeout(args.timeoutMs)) : page.locator('body');
      const snapshot = await loc.ariaSnapshot({ timeout: ctx.timeout(args.timeoutMs) });
      const t = truncate(snapshot, Math.min(args.maxChars ?? out.maxTextChars, out.maxTextChars));
      return ok({ url: page.url(), title: await page.title(), snapshot: t.text, truncated: t.truncated });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_list_downloads',
      title: 'List downloads',
      category: 'inspection',
      description: 'List files downloaded (or blocked) in a session, with saved paths.',
      inputSchema: z.object({ sessionId: SessionTabFields.sessionId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const session = await ctx.session(args.sessionId);
      return ok({ sessionId: session.id, downloadsEnabled: deps.permissions.isAllowed('download'), downloads: session.downloads });
    },
  );
}
