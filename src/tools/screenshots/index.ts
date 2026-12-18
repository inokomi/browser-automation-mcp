import type { McpServer } from '@modelcontextprotocol/server';
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { TargetSchema, describeTarget, resolveSingle } from '../../browser/locator.js';
import { BrowserMcpError } from '../../utils/errors.js';
import { ensureDir, safeFileName, timestampForFile } from '../../utils/fs.js';
import { defineTool, SessionTabFields, TimeoutField, type ToolDeps } from '../registry.js';
import { ok } from '../results.js';

export interface ScreenshotFile {
  file: string;
  path: string;
  bytes: number;
  createdAt: string;
  uri: string;
}

/** List saved screenshots, newest first. Shared with the screenshots resource. */
export async function listScreenshots(dir: string, limit = 50): Promise<ScreenshotFile[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /\.(png|jpe?g)$/i.test(n));
  } catch {
    return [];
  }
  const files = await Promise.all(
    names.map(async (file) => {
      const full = path.join(dir, file);
      const st = await stat(full);
      return { file, path: full, bytes: st.size, createdAt: st.mtime.toISOString(), uri: `browser://screenshots/${encodeURIComponent(file)}` };
    }),
  );
  return files.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

export function registerScreenshotTools(server: McpServer, deps: ToolDeps): void {
  const { config } = deps;

  defineTool(
    server,
    deps,
    {
      name: 'browser_screenshot',
      title: 'Take screenshot',
      category: 'screenshots',
      description:
        'Capture the viewport, the full scrollable page, or one element as PNG or JPEG. The image is saved to the screenshot directory ' +
        'and returned inline (unless larger than the configured inline limit; it is then available as a resource).',
      inputSchema: z.object({
        ...SessionTabFields,
        fullPage: z.boolean().optional().describe('Capture the whole scrollable page instead of the viewport'),
        target: TargetSchema.optional().describe('Capture only this element'),
        format: z.enum(['png', 'jpeg']).optional().describe('Default png'),
        quality: z.number().int().min(1).max(100).optional().describe('JPEG quality'),
        name: z.string().max(80).optional().describe('File name prefix'),
        inline: z.boolean().optional().describe('Return image data in the result (default true)'),
        ...TimeoutField,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      deps.permissions.assert('screenshot');
      if (args.fullPage && args.target) throw new BrowserMcpError('INVALID_INPUT', 'Use either fullPage or target, not both');
      if (args.quality && args.format !== 'jpeg') throw new BrowserMcpError('INVALID_INPUT', 'quality only applies to format "jpeg"');
      const { session, tab, page } = await ctx.resolve(args);
      const type = args.format ?? 'png';
      const timeout = ctx.timeout(args.timeoutMs);
      const opts = { type, timeout, ...(args.quality ? { quality: args.quality } : {}) } as const;
      const buffer = args.target
        ? await (await resolveSingle(page, args.target, timeout)).screenshot(opts)
        : await page.screenshot({ ...opts, fullPage: Boolean(args.fullPage) });

      await ensureDir(config.paths.screenshotDir);
      const prefix = args.name ? safeFileName(args.name, 'shot') : `${session.id}_${tab.id}`;
      const file = `${prefix}_${timestampForFile()}.${type === 'jpeg' ? 'jpg' : 'png'}`;
      const full = path.join(config.paths.screenshotDir, file);
      try {
        await writeFile(full, buffer);
      } catch (err) {
        throw new BrowserMcpError('FILESYSTEM_ERROR', `Could not save screenshot: ${(err as Error).message}`, 'Check paths.screenshotDir permissions.');
      }

      const inlineAllowed = args.inline !== false && buffer.length <= config.output.inlineScreenshotMaxBytes;
      const info = {
        file,
        path: full,
        uri: `browser://screenshots/${encodeURIComponent(file)}`,
        bytes: buffer.length,
        format: type,
        mode: args.target ? `element ${describeTarget(args.target)}` : args.fullPage ? 'full page' : 'viewport',
        url: page.url(),
        inlined: inlineAllowed,
        ...(args.inline !== false && !inlineAllowed ? { note: `Image exceeds inline limit (${config.output.inlineScreenshotMaxBytes} bytes); read it via the resource URI.` } : {}),
      };
      return ok(info, inlineAllowed ? [{ type: 'image', data: buffer.toString('base64'), mimeType: type === 'png' ? 'image/png' : 'image/jpeg' }] : []);
    },
  );

  defineTool(
    server,
    deps,
    {
      name: 'browser_list_screenshots',
      title: 'List screenshots',
      category: 'screenshots',
      description: 'List saved screenshots (newest first) with paths and resource URIs.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => ok({ directory: config.paths.screenshotDir, screenshots: await listScreenshots(config.paths.screenshotDir, args.limit ?? 50) }),
  );
}
