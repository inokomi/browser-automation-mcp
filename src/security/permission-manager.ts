import type { Permissions } from '../config/permissions.js';
import { BrowserMcpError, PermissionDeniedError } from '../utils/errors.js';
import { DomainValidator, type Resolver } from './domain-validator.js';

/**
 * Capabilities a tool can require. Every tool declares the capabilities it needs
 * and the permission manager is the single place they are granted or denied.
 */
export type Capability =
  | 'navigate'
  | 'interact' // clicks, hovers that may trigger actions, key presses, selects
  | 'input' // typing / filling text into fields
  | 'submit' // form submission
  | 'screenshot'
  | 'download'
  | 'upload'
  | 'evaluate'
  | 'html'
  | 'auth_state_read'
  | 'auth_state_write';

/** Capabilities that modify page state; all are refused in read-only mode. */
const MUTATING: ReadonlySet<Capability> = new Set(['interact', 'input', 'submit', 'upload', 'evaluate', 'download', 'auth_state_write']);

const DENIAL_HINTS: Record<Capability, string> = {
  navigate: 'Navigation is disabled (permissions.allowNavigation / BROWSER_MCP_ALLOW_NAVIGATION).',
  interact: 'Page interaction is disabled (permissions.allowInteraction / BROWSER_MCP_ALLOW_INTERACTION).',
  input: 'Page interaction is disabled (permissions.allowInteraction / BROWSER_MCP_ALLOW_INTERACTION).',
  submit: 'Form submission is disabled (permissions.allowFormSubmission / BROWSER_MCP_ALLOW_FORM_SUBMISSION).',
  screenshot: 'Screenshots are disabled (permissions.allowScreenshots / BROWSER_MCP_ALLOW_SCREENSHOTS).',
  download: 'File downloads are disabled (permissions.allowDownloads / BROWSER_MCP_ALLOW_DOWNLOADS).',
  upload: 'File uploads are disabled (permissions.allowUploads / BROWSER_MCP_ALLOW_UPLOADS).',
  evaluate: 'JavaScript execution is disabled (permissions.allowJavaScriptExecution / BROWSER_MCP_ALLOW_JS_EXECUTION).',
  html: 'Raw HTML access is disabled (permissions.allowHtmlAccess / BROWSER_MCP_ALLOW_HTML_ACCESS).',
  auth_state_read: 'Authentication state management is disabled (permissions.allowAuthStateManagement / BROWSER_MCP_ALLOW_AUTH_STATE).',
  auth_state_write: 'Authentication state management is disabled (permissions.allowAuthStateManagement / BROWSER_MCP_ALLOW_AUTH_STATE).',
};

export class PermissionManager {
  readonly domains: DomainValidator;

  constructor(
    readonly permissions: Permissions,
    resolver?: Resolver,
  ) {
    this.domains = new DomainValidator(permissions.domains, resolver);
  }

  isAllowed(cap: Capability): boolean {
    const p = this.permissions;
    if (p.readOnly && MUTATING.has(cap)) return false;
    switch (cap) {
      case 'navigate':
        return p.allowNavigation;
      case 'interact':
      case 'input':
        return p.allowInteraction;
      case 'submit':
        return p.allowInteraction && p.allowFormSubmission;
      case 'screenshot':
        return p.allowScreenshots;
      case 'download':
        return p.allowDownloads;
      case 'upload':
        return p.allowInteraction && p.allowUploads;
      case 'evaluate':
        return p.allowJavaScriptExecution;
      case 'html':
        return p.allowHtmlAccess;
      case 'auth_state_read':
      case 'auth_state_write':
        return p.allowAuthStateManagement;
    }
  }

  /** Throws PermissionDeniedError unless every capability is granted. */
  assert(...caps: Capability[]): void {
    for (const cap of caps) {
      if (this.isAllowed(cap)) continue;
      if (this.permissions.readOnly && MUTATING.has(cap)) {
        throw new PermissionDeniedError(
          `"${cap}" is not permitted: the server is in read-only mode`,
          'Read-only mode is enabled (permissions.readOnly / BROWSER_MCP_READ_ONLY). Only navigation, inspection and screenshots are available.',
        );
      }
      throw new PermissionDeniedError(`"${cap}" is not permitted by the server configuration`, DENIAL_HINTS[cap]);
    }
  }

  /** Validates a top-level navigation target. Throws if not permitted. */
  async assertNavigationUrl(url: string): Promise<URL> {
    this.assert('navigate');
    const verdict = await this.domains.checkNavigation(url);
    if (!verdict.allowed) {
      if (verdict.reason.startsWith('Invalid URL')) {
        throw new BrowserMcpError('INVALID_INPUT', verdict.reason, 'Use an absolute URL such as https://example.com/');
      }
      throw new PermissionDeniedError(`Navigation to ${url} blocked: ${verdict.reason}`, 'Adjust permissions.domains in the server configuration if this destination should be reachable.');
    }
    return verdict.url;
  }

  /** Whether non-GET requests (form posts, XHR writes) must be blocked at the network layer. */
  get blockNonGetRequests(): boolean {
    return this.permissions.readOnly;
  }

  /** Whether non-GET top-level navigations (classic form posts) must be blocked. */
  get blockFormPosts(): boolean {
    return this.permissions.readOnly || !this.permissions.allowFormSubmission || !this.permissions.allowInteraction;
  }

  summary(): Record<string, boolean> {
    const caps: Capability[] = ['navigate', 'interact', 'input', 'submit', 'screenshot', 'download', 'upload', 'evaluate', 'html', 'auth_state_read', 'auth_state_write'];
    return Object.fromEntries(caps.map((c) => [c, this.isAllowed(c)]));
  }
}
