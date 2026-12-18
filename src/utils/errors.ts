import { errors as playwrightErrors } from 'playwright';

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'SESSION_NOT_FOUND'
  | 'TAB_NOT_FOUND'
  | 'TAB_CLOSED'
  | 'TAB_CRASHED'
  | 'SESSION_CLOSED'
  | 'LIMIT_REACHED'
  | 'PERMISSION_DENIED'
  | 'CONFIRMATION_DENIED'
  | 'NAVIGATION_FAILED'
  | 'ELEMENT_NOT_FOUND'
  | 'TIMEOUT'
  | 'BROWSER_LAUNCH_FAILED'
  | 'BROWSER_ERROR'
  | 'FILESYSTEM_ERROR'
  | 'INTERNAL_ERROR';

/** An error that is safe and useful to show to the MCP client. */
export class BrowserMcpError extends Error {
  override name = 'BrowserMcpError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly hint?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export class PermissionDeniedError extends BrowserMcpError {
  override name = 'PermissionDeniedError';
  constructor(message: string, hint?: string) {
    super('PERMISSION_DENIED', message, hint);
  }
}

const CLOSED_PATTERNS = [/Target page, context or browser has been closed/i, /Target closed/i, /has been closed/i, /Browser has been closed/i];

/**
 * Normalizes any thrown value into a BrowserMcpError with an actionable hint.
 * Playwright's own messages are kept (they are descriptive) but trimmed of call logs.
 */
export function toBrowserMcpError(err: unknown): BrowserMcpError {
  if (err instanceof BrowserMcpError) return err;
  if (err instanceof playwrightErrors.TimeoutError) {
    return new BrowserMcpError(
      'TIMEOUT',
      firstLines(err.message),
      'The element or condition did not appear in time. Check the locator with browser_get_interactive_elements or browser_snapshot, or raise timeoutMs.',
      { cause: err },
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  if (CLOSED_PATTERNS.some((re) => re.test(message))) {
    return new BrowserMcpError(
      'TAB_CLOSED',
      firstLines(message),
      'The tab, session or browser was closed. Use browser_list_tabs / browser_list_sessions to find a live target, or create a new one.',
      { cause: err },
    );
  }
  if (/strict mode violation/i.test(message)) {
    return new BrowserMcpError(
      'INVALID_INPUT',
      firstLines(message),
      'The locator matched several elements. Make it more specific (role + name, exact: true) or pass "nth".',
      { cause: err },
    );
  }
  if (/net::ERR_|NS_ERROR_|Navigation failed|navigation to .* failed/i.test(message)) {
    return new BrowserMcpError('NAVIGATION_FAILED', firstLines(message), 'Check the URL and network access.', { cause: err });
  }
  if (err instanceof Error && 'code' in err && typeof (err as NodeJS.ErrnoException).code === 'string' && (err as NodeJS.ErrnoException).syscall) {
    return new BrowserMcpError('FILESYSTEM_ERROR', message, undefined, { cause: err });
  }
  return new BrowserMcpError('BROWSER_ERROR', firstLines(message), undefined, { cause: err });
}

/** Playwright appends long "Call log:" sections; keep the informative head. */
function firstLines(message: string, max = 6): string {
  const head = message.split(/\n\s*Call log:/i)[0] ?? message;
  return head.split('\n').slice(0, max).join('\n').trim();
}
