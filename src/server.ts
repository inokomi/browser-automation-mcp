import { McpServer } from '@modelcontextprotocol/server';
import { createRequire } from 'node:module';
import { registerPrompts } from './prompts/index.js';
import { registerResources } from './resources/index.js';
import { SensitiveActionGuard } from './security/sensitive-action-guard.js';
import { registerAuthTools } from './tools/authentication/index.js';
import { registerInspectionTools } from './tools/inspection/index.js';
import { registerInteractionTools } from './tools/interaction/index.js';
import { registerMonitoringTools } from './tools/monitoring/index.js';
import { registerNavigationTools } from './tools/navigation/index.js';
import type { CoreServices, ToolDeps } from './tools/registry.js';
import { registerScreenshotTools } from './tools/screenshots/index.js';
import { registerSessionTools } from './tools/sessions/index.js';
import { registerTabTools } from './tools/tabs/index.js';

const pkg = createRequire(import.meta.url)('../package.json') as { name: string; version: string };

export const SERVER_INSTRUCTIONS = `Browser automation via Playwright.
- Sessions persist across calls; most tools accept optional sessionId/tabId (defaults: the only session, its active tab). A session is created automatically on first use if none exists.
- Find elements with user-facing locators: {"role":"button","name":"Sign in"}, {"label":"Email"}, {"placeholder":"Search"}, {"text":"..."}; use {"selector":"css"} only as a fallback. browser_get_interactive_elements returns ready-made locator objects.
- Prefer browser_snapshot / browser_get_text / browser_get_interactive_elements over browser_get_html.
- Wait for conditions with browser_wait (element, text, URL) instead of fixed pauses.
- Permissions are enforced by the server (domains, read-only mode, uploads, downloads, JS execution, form submission). A PERMISSION_DENIED error is final: do not try to work around it.
- For logins: the human enters passwords, MFA codes and CAPTCHAs in the browser window; never ask for secrets in chat. Save the result with browser_save_auth_state.`;

/**
 * Create an MCP server instance over shared core services. Called once per client
 * connection (the stdio entry serves one), keeping transport and browser logic apart.
 */
export function createMcpServer(core: CoreServices): McpServer {
  const server = new McpServer(
    { name: pkg.name, version: pkg.version, title: 'Browser Automation MCP' },
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  const deps: ToolDeps = {
    ...core,
    guard: new SensitiveActionGuard(core.config.permissions.sensitiveActions, () => server.server.getClientCapabilities()),
  };

  registerSessionTools(server, deps);
  registerTabTools(server, deps);
  registerNavigationTools(server, deps);
  registerInteractionTools(server, deps);
  registerInspectionTools(server, deps);
  registerScreenshotTools(server, deps);
  registerAuthTools(server, deps);
  registerMonitoringTools(server, deps);
  registerResources(server, core);
  registerPrompts(server);
  return server;
}
