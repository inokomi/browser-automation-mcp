import type { CallToolResult } from '@modelcontextprotocol/server';
import type { BrowserMcpError } from '../utils/errors.js';

type Content = CallToolResult['content'][number];

/** Successful tool result: readable JSON text plus the same data as structuredContent. */
export function ok(data: Record<string, unknown>, extra: Content[] = []): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }, ...extra],
    structuredContent: data,
  };
}

/** Tool-level error: the model sees the code, message and a hint on what to do next. */
export function fail(err: BrowserMcpError): CallToolResult {
  const error = { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) };
  return {
    isError: true,
    content: [{ type: 'text', text: `Error [${err.code}]: ${err.message}${err.hint ? `\nHint: ${err.hint}` : ''}` }],
    structuredContent: { error },
  };
}
