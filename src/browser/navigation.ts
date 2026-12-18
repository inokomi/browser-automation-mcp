import type { Page, Response } from 'playwright';
import type { PermissionManager } from '../security/permission-manager.js';
import { BrowserMcpError, PermissionDeniedError } from '../utils/errors.js';
import type { BrowserSession } from './session.js';

export interface NavigationResult {
  url: string;
  title: string;
  status: number | null;
  ok: boolean;
}

/**
 * Run a navigation-causing operation and report where the page ended up. Requests the
 * security router aborted surface as PERMISSION_DENIED with the policy reason, and the
 * final URL is re-validated so redirects cannot land on a forbidden destination.
 */
export async function guardedNavigation(
  session: BrowserSession,
  page: Page,
  permissions: PermissionManager,
  op: () => Promise<Response | null>,
): Promise<NavigationResult> {
  const violationsBefore = session.violations.length;
  const newBlock = () =>
    session.violations.slice(violationsBefore).find((x) => x.type === 'navigation_blocked' || x.type === 'form_post_blocked' || x.type === 'write_request_blocked');
  const denied = (reason?: string) =>
    new PermissionDeniedError(
      `Navigation blocked by policy: ${reason ?? 'destination not permitted'}`,
      'Adjust permissions.domains in the server configuration if this destination should be reachable.',
    );
  let response: Response | null;
  try {
    response = await op();
  } catch (err) {
    const v = newBlock();
    if (v || /ERR_BLOCKED_BY_CLIENT/.test((err as Error).message ?? '')) throw denied(v?.reason);
    throw err;
  }
  // A block can also happen without the operation throwing (e.g. the post-navigation
  // check moved the page away); never report that as a success.
  const late = newBlock();
  if (late) throw denied(late.reason);
  const finalUrl = page.url();
  if (/^(https?|file):/i.test(finalUrl)) {
    const verdict = await permissions.domains.checkNavigation(finalUrl);
    if (!verdict.allowed) {
      await page.goto('about:blank').catch(() => undefined);
      throw new PermissionDeniedError(`Navigation ended on a forbidden destination (likely a redirect): ${verdict.reason}`);
    }
  }
  const status = response?.status() ?? null;
  return { url: page.url(), title: await page.title().catch(() => ''), status, ok: status === null || status < 400 };
}

export const WAIT_UNTIL = ['load', 'domcontentloaded', 'networkidle', 'commit'] as const;
export type WaitUntil = (typeof WAIT_UNTIL)[number];

export function assertHistoryMoved(res: Response | null, page: Page, before: string, direction: string): void {
  if (res === null && page.url() === before) {
    throw new BrowserMcpError('NAVIGATION_FAILED', `No ${direction} history entry for this tab`, 'Use browser_navigate instead.');
  }
}
