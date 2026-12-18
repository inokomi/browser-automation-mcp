import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const user = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });

/**
 * Reusable workflows that encode the safe way to use the tools — especially the
 * human-in-the-loop login, which must never try to defeat MFA or CAPTCHA.
 */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'login_and_save_auth',
    {
      title: 'Log in and save authentication state',
      description: 'Guide a login to a website with the human handling credentials/MFA, then save the session for reuse.',
      argsSchema: z.object({
        url: z.string().describe('Login page URL'),
        profile: z.string().describe('Name to save the authentication state under'),
      }),
    },
    ({ url, profile }) =>
      user(
        [
          `Help me log in to ${url} and save the logged-in state as profile "${profile}".`,
          '',
          'Steps:',
          `1. browser_create_session with url "${url}" (the operator should run the server in headed mode so I can see the browser window).`,
          '2. Use browser_snapshot or browser_get_interactive_elements to find the login form.',
          '3. Ask me for the username. Never ask me to paste passwords or one-time codes into the chat: I will type secrets, MFA codes and solve any CAPTCHA directly in the browser window myself. Do not attempt to bypass MFA, CAPTCHA or any other security control.',
          '4. When I say I am done, verify the login succeeded (browser_get_page_info / browser_snapshot).',
          `5. browser_save_auth_state with profile "${profile}". Then tell me future sessions can use authProfile "${profile}".`,
        ].join('\n'),
      ),
  );

  server.registerPrompt(
    'inspect_page',
    {
      title: 'Inspect a web page',
      description: 'Open a page and produce a structured summary of its content and interactive elements.',
      argsSchema: z.object({ url: z.string().describe('Page URL'), focus: z.string().optional().describe('What to pay attention to') }),
    },
    ({ url, focus }) =>
      user(
        [
          `Inspect ${url}${focus ? `, focusing on: ${focus}` : ''}.`,
          '',
          `1. browser_navigate to ${url}.`,
          '2. browser_snapshot for the page structure, and browser_get_interactive_elements for actionable controls.',
          '3. browser_screenshot (viewport) for a visual check.',
          '4. Summarize: purpose of the page, main sections, key actions available (with the locator to use for each), and anything broken (see browser_get_console).',
          'Prefer structured tools over browser_get_html.',
        ].join('\n'),
      ),
  );

  server.registerPrompt(
    'fill_form',
    {
      title: 'Fill a web form',
      description: 'Fill a form on a page from provided data, verifying each field, and stop before submitting unless told otherwise.',
      argsSchema: z.object({
        url: z.string().describe('Page with the form'),
        data: z.string().describe('Field values, e.g. as JSON or "Label: value" lines'),
        submit: z.enum(['yes', 'no']).optional().describe('Submit at the end (default no)'),
      }),
    },
    ({ url, data, submit }) =>
      user(
        [
          `Fill the form on ${url} with this data:`,
          data,
          '',
          '1. browser_navigate, then browser_get_interactive_elements (use "within" to scope to the form).',
          '2. For each field use the suggested locator: browser_fill for text, browser_select_option for selects, browser_click for checkboxes/radios.',
          '3. Re-read the field values with browser_get_interactive_elements to verify.',
          submit === 'yes'
            ? '4. Submit the form by clicking its submit button, then report the resulting page (URL, title, any confirmation or error messages).'
            : '4. Do NOT submit. Show me a summary of what was filled and wait for my go-ahead.',
        ].join('\n'),
      ),
  );
}
