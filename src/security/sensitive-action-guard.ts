import {
  acceptedContent,
  inputRequired,
  type ClientCapabilities,
  type InputRequiredResult,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Permissions, SensitiveAction } from '../config/permissions.js';
import { BrowserMcpError } from '../utils/errors.js';

const CONFIRM_KEY = 'browser_mcp_confirm';
const ConfirmSchema = z.object({ confirm: z.boolean() });

const ENVELOPE_VERSION = 'io.modelcontextprotocol/protocolVersion';
const ENVELOPE_CAPS = 'io.modelcontextprotocol/clientCapabilities';

/**
 * Outcome of a confirmation check:
 * - `confirmed`: proceed with the action
 * - `input_required`: return this result from the tool handler; the client asks the
 *   human and retries the call (2026-07-28 multi-round-trip flow)
 */
export type ConfirmationOutcome = { kind: 'confirmed'; via: 'operator' | 'human' } | { kind: 'input_required'; result: InputRequiredResult };

/**
 * Gate for sensitive actions. Approval never comes from tool arguments (which the
 * model controls): it comes from the human through MCP elicitation, or from the
 * operator's configuration (`confirmation: "allow"`).
 */
export class SensitiveActionGuard {
  constructor(
    private readonly policy: Permissions['sensitiveActions'],
    /** Capabilities from a 2025-era `initialize` handshake. */
    private readonly legacyClientCapabilities: () => ClientCapabilities | undefined,
  ) {}

  requiresConfirmation(action: SensitiveAction): boolean {
    return this.policy.requireConfirmation.includes(action);
  }

  /**
   * Ensure `action` is authorized. Throws CONFIRMATION_DENIED when refused; returns an
   * `input_required` outcome when the human must be asked on a modern connection.
   */
  async confirm(ctx: ServerContext, action: SensitiveAction, message: string): Promise<ConfirmationOutcome> {
    if (!this.requiresConfirmation(action)) return { kind: 'confirmed', via: 'operator' };

    switch (this.policy.confirmation) {
      case 'allow':
        return { kind: 'confirmed', via: 'operator' };
      case 'deny':
        throw new BrowserMcpError(
          'CONFIRMATION_DENIED',
          `Sensitive action "${action}" is refused by server policy`,
          'permissions.sensitiveActions.confirmation is "deny". An operator must change it to "elicit" or "allow".',
        );
      case 'elicit':
        return this.elicit(ctx, action, message);
    }
  }

  private async elicit(ctx: ServerContext, action: SensitiveAction, message: string): Promise<ConfirmationOutcome> {
    const prompt = `The AI assistant wants to perform a sensitive browser action (${action}):\n\n${message}\n\nAllow it?`;
    const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
    const modern = envelope?.[ENVELOPE_VERSION] !== undefined;

    if (modern) {
      // Retried call: the client attached the human's answer.
      const responses = ctx.mcpReq.inputResponses;
      if (responses && CONFIRM_KEY in responses) {
        const content = acceptedContent(responses, CONFIRM_KEY, ConfirmSchema);
        if (content?.confirm === true) return { kind: 'confirmed', via: 'human' };
        throw this.declined(action);
      }
      const caps = envelope?.[ENVELOPE_CAPS] as ClientCapabilities | undefined;
      if (!caps?.elicitation) throw this.unsupported(action);
      return {
        kind: 'input_required',
        result: inputRequired({
          inputRequests: { [CONFIRM_KEY]: inputRequired.elicit({ message: prompt, requestedSchema: ConfirmSchema }) },
        }),
      };
    }

    if (!this.legacyClientCapabilities()?.elicitation) throw this.unsupported(action);
    const answer = await ctx.mcpReq.elicitInput({
      mode: 'form',
      message: prompt,
      requestedSchema: {
        type: 'object',
        properties: { confirm: { type: 'boolean', title: 'Allow this action', description: message.slice(0, 200) } },
        required: ['confirm'],
      },
    });
    if (answer.action === 'accept' && answer.content?.confirm === true) return { kind: 'confirmed', via: 'human' };
    throw this.declined(action);
  }

  private declined(action: SensitiveAction): BrowserMcpError {
    return new BrowserMcpError('CONFIRMATION_DENIED', `The user did not approve the sensitive action "${action}"`, 'Do not retry unless the user asks for it.');
  }

  private unsupported(action: SensitiveAction): BrowserMcpError {
    return new BrowserMcpError(
      'CONFIRMATION_DENIED',
      `Sensitive action "${action}" needs human confirmation, but the connected MCP client does not support elicitation`,
      'An operator can pre-authorize it with permissions.sensitiveActions.confirmation="allow", or remove it from requireConfirmation.',
    );
  }
}
