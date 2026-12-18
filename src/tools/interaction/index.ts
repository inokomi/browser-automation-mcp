import type { InputRequiredResult, McpServer } from '@modelcontextprotocol/server';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import { z } from 'zod';
import { wouldSubmitForm } from '../../browser/dom-inspector.js';
import { TargetSchema, describeTarget, resolveSingle } from '../../browser/locator.js';
import { BrowserMcpError } from '../../utils/errors.js';
import { resolveInside } from '../../utils/fs.js';
import { truncate } from '../../utils/text.js';
import { defineTool, SessionTabFields, TimeoutField, type ToolContext, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

const Modifiers = z.array(z.enum(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'])).optional();

async function pageState(page: Page) {
  return { url: page.url(), title: await page.title().catch(() => '') };
}

/**
 * If the action would submit a form, require the submit capability (and confirmation
 * when configured). Returns an input_required result to hand back, or undefined.
 */
async function guardSubmission(ctx: ToolContext, locator: Locator, action: 'click' | 'enter', what: string): Promise<InputRequiredResult | undefined> {
  if (!(await wouldSubmitForm(locator, action))) return undefined;
  ctx.deps.permissions.assert('submit');
  return ctx.confirm('submit', `Submit a form by ${action === 'click' ? 'clicking' : 'pressing Enter in'} ${what} on ${locator.page().url()}`);
}

function requireHoverAllowed(deps: ToolDeps): void {
  // Hover and scroll only reveal content, so they stay available in read-only mode,
  // but the operator's global interaction switch still applies.
  if (!deps.permissions.permissions.allowInteraction) deps.permissions.assert('interact');
}

export function registerInteractionTools(server: McpServer, deps: ToolDeps): void {
  const { permissions } = deps;

  defineTool(
    server,
    deps,
    {
      name: 'browser_click',
      title: 'Click element',
      category: 'interaction',
      description:
        'Click an element found by a user-facing locator (role+name, label, text, placeholder, testId) or a selector. ' +
        'Waits for the element to be actionable. Clicking a submit button is subject to the form-submission policy.',
      inputSchema: z.object({
        ...SessionTabFields,
        target: TargetSchema,
        button: z.enum(['left', 'right', 'middle']).optional(),
        clickCount: z.number().int().min(1).max(3).optional().describe('2 for double-click'),
        modifiers: Modifiers,
        force: z.boolean().optional().describe('Skip actionability checks (use only if a normal click fails because of overlays)'),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      permissions.assert('interact');
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const loc = await resolveSingle(page, args.target, timeout);
      const pending = await guardSubmission(ctx, loc, 'click', describeTarget(args.target));
      if (pending) return pending;
      await loc.click({
        timeout,
        ...(args.button ? { button: args.button } : {}),
        ...(args.clickCount ? { clickCount: args.clickCount } : {}),
        ...(args.modifiers ? { modifiers: args.modifiers } : {}),
        ...(args.force ? { force: true } : {}),
      });
      return ok({ clicked: describeTarget(args.target), ...(await pageState(page)) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_type',
      title: 'Type text',
      category: 'interaction',
      description:
        'Type text key-by-key into an element (fires keydown/keypress/keyup per character, for inputs with typing handlers). ' +
        'Use browser_fill to set a field value directly. The typed text is never logged or echoed back.',
      inputSchema: z.object({
        ...SessionTabFields,
        target: TargetSchema,
        text: z.string().max(10_000),
        delayMs: z.number().int().min(0).max(500).optional().describe('Delay between key presses'),
        clear: z.boolean().optional().describe('Clear the field first'),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      permissions.assert('input');
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const loc = await resolveSingle(page, args.target, timeout);
      if (args.clear) await loc.clear({ timeout });
      await loc.pressSequentially(args.text, { timeout, ...(args.delayMs ? { delay: args.delayMs } : {}) });
      return ok({ typedInto: describeTarget(args.target), characters: args.text.length, ...(await pageState(page)) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_fill',
      title: 'Fill field',
      category: 'interaction',
      description:
        'Set the value of an input, textarea or contenteditable element (replacing existing content). ' +
        'Set submit=true to press Enter afterwards (subject to the form-submission policy). The value is never logged or echoed back.',
      inputSchema: z.object({
        ...SessionTabFields,
        target: TargetSchema,
        value: z.string().max(100_000),
        submit: z.boolean().optional().describe('Press Enter after filling'),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      permissions.assert('input');
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const loc = await resolveSingle(page, args.target, timeout);
      if (args.submit) {
        const pending = await guardSubmission(ctx, loc, 'enter', describeTarget(args.target));
        if (pending) return pending;
      }
      await loc.fill(args.value, { timeout });
      if (args.submit) await loc.press('Enter', { timeout });
      return ok({ filled: describeTarget(args.target), characters: args.value.length, submitted: Boolean(args.submit), ...(await pageState(page)) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_select_option',
      title: 'Select option',
      category: 'interaction',
      description: 'Select option(s) in a <select> element by value, label or index.',
      inputSchema: z
        .object({
          ...SessionTabFields,
          target: TargetSchema,
          values: z.array(z.string()).min(1).optional().describe('Option values'),
          labels: z.array(z.string()).min(1).optional().describe('Option visible labels'),
          indices: z.array(z.number().int().min(0)).min(1).optional().describe('Option indices (0-based)'),
          ...TimeoutField,
        })
        .refine((a) => [a.values, a.labels, a.indices].filter(Boolean).length === 1, { message: 'Specify exactly one of: values, labels, indices' }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      permissions.assert('input');
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const loc = await resolveSingle(page, args.target, timeout);
      const selection = args.values
        ? args.values.map((value) => ({ value }))
        : args.labels
          ? args.labels.map((label) => ({ label }))
          : (args.indices ?? []).map((index) => ({ index }));
      const selected = await loc.selectOption(selection, { timeout });
      return ok({ selectedValues: selected, target: describeTarget(args.target), ...(await pageState(page)) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_press_key',
      title: 'Press key',
      category: 'interaction',
      description:
        'Press a key or chord (e.g. "Enter", "Escape", "ArrowDown", "Control+A", "Tab") on a target element, or on the focused element if no target is given. ' +
        'Enter inside a form field is subject to the form-submission policy.',
      inputSchema: z.object({
        ...SessionTabFields,
        key: z.string().min(1).max(50),
        target: TargetSchema.optional(),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      permissions.assert('interact');
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const loc = args.target ? await resolveSingle(page, args.target, timeout) : page.locator(':focus');
      const isEnter = /(^|\+)(Enter|NumpadEnter)$/i.test(args.key);
      if (isEnter && (args.target || (await loc.count()) > 0)) {
        const pending = await guardSubmission(ctx, loc, 'enter', args.target ? describeTarget(args.target) : 'the focused element');
        if (pending) return pending;
      }
      if (args.target) await loc.press(args.key, { timeout });
      else await page.keyboard.press(args.key);
      return ok({ pressed: args.key, ...(args.target ? { target: describeTarget(args.target) } : {}), ...(await pageState(page)) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_hover',
      title: 'Hover element',
      category: 'interaction',
      description: 'Move the mouse over an element (reveals menus and tooltips).',
      inputSchema: z.object({ ...SessionTabFields, target: TargetSchema, ...TimeoutField }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      requireHoverAllowed(deps);
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const loc = await resolveSingle(page, args.target, timeout);
      await loc.hover({ timeout });
      return ok({ hovered: describeTarget(args.target) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_scroll',
      title: 'Scroll',
      category: 'interaction',
      description: 'Scroll an element into view (target), or scroll the page by direction/amount, or to the top/bottom.',
      inputSchema: z.object({
        ...SessionTabFields,
        target: TargetSchema.optional().describe('Scroll this element into view'),
        direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']).optional(),
        amount: z.number().int().min(1).max(100_000).optional().describe('Pixels for up/down/left/right (default: one viewport)'),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      requireHoverAllowed(deps);
      const { page } = await ctx.resolve(args);
      if (args.target) {
        const loc = await resolveSingle(page, args.target, ctx.timeout(args.timeoutMs));
        await loc.scrollIntoViewIfNeeded({ timeout: ctx.timeout(args.timeoutMs) });
      } else {
        const direction = args.direction ?? 'down';
        const vp = page.viewportSize() ?? { width: 1280, height: 800 };
        const amount = args.amount;
        await page.evaluate(
          ({ direction, amount, vp }) => {
            const el = document.scrollingElement ?? document.documentElement;
            const dy = amount ?? Math.round(vp.height * 0.9);
            const dx = amount ?? Math.round(vp.width * 0.9);
            if (direction === 'top') el.scrollTo({ top: 0 });
            else if (direction === 'bottom') el.scrollTo({ top: el.scrollHeight });
            else if (direction === 'down') el.scrollBy({ top: dy });
            else if (direction === 'up') el.scrollBy({ top: -dy });
            else if (direction === 'right') el.scrollBy({ left: dx });
            else el.scrollBy({ left: -dx });
          },
          { direction, amount, vp },
        );
      }
      const pos = await page.evaluate(() => ({
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
      }));
      return ok({ ...pos, atBottom: pos.scrollY + pos.viewportHeight >= pos.scrollHeight - 2 });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_upload_file',
      title: 'Upload file',
      category: 'interaction',
      description:
        'Attach file(s) to a file input. Files must be inside one of the configured upload directories (paths.uploadDirs). ' +
        'Requires uploads to be enabled and, by default, human confirmation.',
      inputSchema: z.object({
        ...SessionTabFields,
        target: TargetSchema,
        files: z.array(z.string().min(1)).min(1).max(20).describe('File paths (absolute, or relative to the first upload directory)'),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      permissions.assert('upload');
      const roots = deps.config.paths.uploadDirs;
      if (roots.length === 0) throw new BrowserMcpError('PERMISSION_DENIED', 'No upload directories are configured (paths.uploadDirs)');
      const resolved = await Promise.all(args.files.map((f) => resolveInside(path.resolve(roots[0]!, f), roots)));
      const { page } = await ctx.resolve(args);
      const timeout = ctx.timeout(args.timeoutMs);
      const loc = await resolveSingle(page, args.target, timeout);
      const pending = await ctx.confirm('upload', `Upload ${resolved.map((f) => path.basename(f)).join(', ')} to ${page.url()}`);
      if (pending) return pending;
      await loc.setInputFiles(resolved, { timeout });
      return ok({ uploaded: resolved.map((f) => path.basename(f)), target: describeTarget(args.target) });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_handle_dialogs',
      title: 'Configure dialog handling',
      category: 'interaction',
      description:
        'Choose how JavaScript dialogs (alert/confirm/prompt) are handled in a session from now on. Default is "dismiss". ' +
        'Handled dialogs are listed by browser_get_page_info.',
      inputSchema: z.object({
        sessionId: SessionTabFields.sessionId,
        mode: z.enum(['accept', 'dismiss']),
        promptText: z.string().max(1_000).optional().describe('Text to enter into prompt() dialogs when accepting'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      if (args.mode === 'accept') permissions.assert('interact');
      const session = await ctx.session(args.sessionId);
      session.tabs.dialogMode = args.mode;
      session.tabs.promptText = args.promptText;
      return ok({ sessionId: session.id, dialogMode: args.mode });
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_evaluate',
      title: 'Execute JavaScript',
      category: 'interaction',
      description:
        'Evaluate a JavaScript expression or function body in the page and return its JSON-serializable result. ' +
        'Disabled unless the operator enables JavaScript execution; requires human confirmation by default.',
      inputSchema: z.object({
        ...SessionTabFields,
        script: z.string().min(1).max(20_000).describe('Expression, e.g. "document.title" or "(() => [...document.links].length)()"'),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      permissions.assert('evaluate');
      const { page } = await ctx.resolve(args);
      const pending = await ctx.confirm('evaluate', `Run this script on ${page.url()}:\n${args.script.slice(0, 500)}${args.script.length > 500 ? '…' : ''}`);
      if (pending) return pending;
      const timeout = ctx.timeout(args.timeoutMs);
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        page.evaluate(args.script),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BrowserMcpError('TIMEOUT', `Script did not finish within ${timeout}ms`)), timeout);
        }),
      ]).finally(() => clearTimeout(timer));
      let serialized: string;
      try {
        serialized = JSON.stringify(result ?? null) ?? 'undefined';
      } catch {
        serialized = String(result);
      }
      const out = truncate(serialized, deps.config.output.maxTextChars);
      return ok({ result: out.text, truncated: out.truncated, type: result === null ? 'null' : typeof result });
    },
  );
}
