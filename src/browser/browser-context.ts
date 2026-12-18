import type { BrowserContext, BrowserContextOptions, Route, Request } from 'playwright';
import type { Config } from '../config/index.js';
import type { PermissionManager } from '../security/permission-manager.js';

export interface SecurityViolation {
  type: 'request_blocked' | 'navigation_blocked' | 'form_post_blocked' | 'write_request_blocked';
  url: string;
  reason: string;
  method: string;
}

/** Context options derived from configuration; per-session overrides are merged by the caller. */
export function buildContextOptions(config: Config, permissions: PermissionManager): BrowserContextOptions {
  const b = config.browser;
  return {
    viewport: b.viewport,
    acceptDownloads: permissions.isAllowed('download'),
    ignoreHTTPSErrors: b.ignoreHttpsErrors,
    // Service workers can serve requests without hitting context.route(); block them so
    // the domain policy sees every request.
    serviceWorkers: 'block',
    ...(b.locale ? { locale: b.locale } : {}),
    ...(b.timezoneId ? { timezoneId: b.timezoneId } : {}),
    ...(b.userAgent ? { userAgent: b.userAgent } : {}),
  };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isMainFrameNavigation(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return false; // service-worker / detached-frame requests have no frame
  }
}

/**
 * Enforce the permission policy at the network layer for every request the context makes,
 * so security never depends on the model choosing the "right" tool. This catches link
 * clicks, scripted navigations, sub-resources, iframes and form posts.
 */
export async function installSecurityRouting(
  context: BrowserContext,
  permissions: PermissionManager,
  onViolation: (v: SecurityViolation) => void,
): Promise<void> {
  await context.route('**/*', async (route: Route, request: Request) => {
    const url = request.url();
    const method = request.method().toUpperCase();
    const mainFrameNav = isMainFrameNavigation(request);
    const abort = async (v: SecurityViolation) => {
      onViolation(v);
      await route.abort('blockedbyclient').catch(() => undefined);
    };
    try {
      if (!SAFE_METHODS.has(method)) {
        if (permissions.blockNonGetRequests) {
          return await abort({ type: 'write_request_blocked', url, method, reason: 'read-only mode blocks non-GET requests' });
        }
        if (request.isNavigationRequest() && permissions.blockFormPosts) {
          return await abort({ type: 'form_post_blocked', url, method, reason: 'form submission is disabled' });
        }
      }
      const check = (u: string) => (mainFrameNav ? permissions.domains.checkNavigation(u) : permissions.domains.checkRequest(u));
      const blockedType = mainFrameNav ? 'navigation_blocked' : 'request_blocked';
      const verdict = await check(url);
      if (!verdict.allowed) {
        return await abort({ type: blockedType, url, method, reason: verdict.reason });
      }

      // Route handlers are not invoked for redirect hops, so a permitted URL could
      // bounce the browser to a forbidden one (e.g. an intranet address). For
      // navigations, fetch without following redirects, vet the Location target,
      // and only then hand the response to the browser; the next hop re-enters here.
      if (request.isNavigationRequest() && permissions.domains.restrictsDestinations) {
        const response = await route.fetch({ maxRedirects: 0 });
        const status = response.status();
        const location = response.headers()['location'];
        if (status >= 300 && status < 400 && location) {
          let target: string;
          try {
            target = new URL(location, url).href;
          } catch {
            return await abort({ type: blockedType, url: location, method, reason: 'redirect to an invalid URL' });
          }
          const next = await check(target);
          if (!next.allowed) {
            return await abort({ type: blockedType, url: target, method, reason: `redirect from ${url} blocked: ${next.reason}` });
          }
        }
        await route.fulfill({ response });
        return;
      }
      await route.fallback();
    } catch {
      // The context may be closing; nothing useful to do with a dead route.
      await route.abort().catch(() => undefined);
    }
  });
}
