import { z } from 'zod';

/**
 * Actions that, when listed in `sensitiveActions.requireConfirmation`, need explicit
 * human approval (via MCP elicitation) before they run. The AI model cannot grant
 * this approval itself: it comes from the client UI or from operator configuration.
 */
export const SENSITIVE_ACTIONS = [
  'evaluate',
  'upload',
  'submit',
  'save_auth_state',
  'delete_auth_state',
] as const;
export type SensitiveAction = (typeof SENSITIVE_ACTIONS)[number];

/**
 * How sensitive actions are authorized:
 * - `elicit`: ask the human through the MCP client (elicitation). Denied if the client can't ask.
 * - `deny`:   always refuse sensitive actions.
 * - `allow`:  the operator pre-authorizes them (use only in trusted, supervised setups).
 */
export const ConfirmationModeSchema = z.enum(['elicit', 'deny', 'allow']);
export type ConfirmationMode = z.infer<typeof ConfirmationModeSchema>;

export const DomainPolicySchema = z
  .object({
    /** If non-empty, top-level navigation is restricted to these hosts. Supports `*.example.com`. */
    allowedDomains: z.array(z.string().min(1)).default([]),
    /** Always blocked, for navigation and for every sub-resource request. Supports `*.example.com`. */
    blockedDomains: z.array(z.string().min(1)).default([]),
    /** Permit `localhost`, `*.localhost` and loopback addresses (127.0.0.0/8, ::1). */
    allowLocalhost: z.boolean().default(false),
    /** Permit private/link-local/CGNAT/unique-local network addresses. */
    allowPrivateNetwork: z.boolean().default(false),
    /** Permit `file://` URLs. */
    allowFileUrls: z.boolean().default(false),
    /**
     * Resolve hostnames and reject those that point at loopback/private addresses
     * (defends against public names such as `127.0.0.1.nip.io`).
     */
    resolveDns: z.boolean().default(true),
  })
  .strict();

export const PermissionsSchema = z
  .object({
    /** Read-only mode: no clicks, typing, uploads or script execution; non-GET requests are blocked. */
    readOnly: z.boolean().default(false),
    allowNavigation: z.boolean().default(true),
    allowInteraction: z.boolean().default(true),
    allowFormSubmission: z.boolean().default(true),
    allowScreenshots: z.boolean().default(true),
    allowDownloads: z.boolean().default(false),
    allowUploads: z.boolean().default(false),
    allowJavaScriptExecution: z.boolean().default(false),
    /** Allow returning raw page HTML (browser_get_html). */
    allowHtmlAccess: z.boolean().default(true),
    /** Allow saving/loading/deleting authentication storage state. */
    allowAuthStateManagement: z.boolean().default(true),
    // `prefault` runs the empty object through the schema so nested defaults apply.
    domains: DomainPolicySchema.prefault({}),
    sensitiveActions: z
      .object({
        confirmation: ConfirmationModeSchema.default('elicit'),
        requireConfirmation: z
          .array(z.enum(SENSITIVE_ACTIONS))
          .default(['evaluate', 'upload', 'save_auth_state', 'delete_auth_state']),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type Permissions = z.infer<typeof PermissionsSchema>;
export type DomainPolicy = z.infer<typeof DomainPolicySchema>;
