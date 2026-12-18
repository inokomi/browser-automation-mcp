# Browser Automation MCP Server

A standalone [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI clients (Claude Desktop, Claude Code, VS Code, Cursor and any other MCP client) drive a real browser through [Playwright](https://playwright.dev).

- **Persistent sessions**: isolated browser contexts that survive across tool calls, with idle expiry and limits
- **Multiple tabs** per session, including popups opened by pages
- **Navigation and interaction** using user-facing locators (role + name, label, placeholder, text), not fragile selectors
- **Inspection**: visible text, accessibility snapshots, interactive-element listings with ready-made locators, attributes, bounded HTML
- **Screenshots**: viewport, full page or element, PNG/JPEG, saved to disk and returned inline
- **Authentication state**: save and restore logins (cookies + localStorage), or persistent on-disk profiles
- **Enforced permissions**: domain allow/block lists, localhost/private-network protection, read-only mode, and per-capability switches, applied at the network layer
- **Human confirmation** for sensitive actions through MCP elicitation
- **Structured JSON logs** with rotation, plus an in-memory execution log that clients can query
- **Headless or headed** Chromium (Firefox and WebKit supported by configuration)

Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`). It serves both the 2025 protocol revisions and 2026-07-28 over stdio.

---

## Contents

- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Building and running](#building-and-running)
- [Connecting to Claude Desktop](#connecting-to-claude-desktop)
- [Connecting to other MCP clients](#connecting-to-other-mcp-clients)
- [Configuration](#configuration)
- [Headless and headed execution](#headless-and-headed-execution)
- [Tools](#tools)
- [Resources and prompts](#resources-and-prompts)
- [Authentication setup](#authentication-setup)
- [Permission configuration](#permission-configuration)
- [Security considerations](#security-considerations)
- [Logging and monitoring](#logging-and-monitoring)
- [Example workflows](#example-workflows)
- [Testing](#testing)
- [Troubleshooting](#troubleshooting)

---

## Architecture

```
 MCP client (Claude Desktop, ...)
        │  JSON-RPC over stdio
 ┌──────▼─────────────────────────────────────────────────────────────┐
 │ src/index.ts   entry: .env, config, signals, serveStdio(factory)   │
 │ src/server.ts  createMcpServer(): registers tools/resources/prompts│
 ├────────────────────────────────────────────────────────────────────┤
 │ src/tools/*    one folder per category; every tool goes through    │
 │                tools/registry.ts → defineTool():                   │
 │                  arg redaction · timing · execution log ·          │
 │                  error → isError result (server never crashes)     │
 ├───────────────────────────────┬────────────────────────────────────┤
 │ src/security/                 │ src/browser/                       │
 │  permission-manager  (caps)   │  browser-manager  (launch, crash)  │
 │  domain-validator  (URLs/IPs) │  session-manager  (create/expire)  │
 │  sensitive-action-guard       │  session / tab-manager (tabs,      │
 │   (elicitation)               │   popups, dialogs, downloads)      │
 │                               │  browser-context (network policy)  │
 │                               │  locator · dom-inspector · auth    │
 ├───────────────────────────────┴────────────────────────────────────┤
 │ src/config (zod-validated: defaults < file < env)  src/logging     │
 └────────────────────────────────────────────────────────────────────┘
                              │ Playwright
                         Chromium / Firefox / WebKit
```

Design points:

- **Transport-independent core.** `src/app.ts` builds the browser, session, permission and logging services with no MCP dependency. `src/server.ts` builds an `McpServer` over them, and `src/index.ts` binds it to stdio with the SDK's `serveStdio` factory entry. Adding an HTTP transport means adding another entry point that reuses `createApp` and `createMcpServer`.
- **One path to the browser.** Every tool resolves sessions and tabs through `SessionManager`, and checks capabilities through `PermissionManager`. No tool talks to Playwright on its own.
- **Security enforced below the tools.** Each browser context gets a request router (`browser-context.ts`) that applies the domain policy to every request: link clicks, scripted navigations, redirects, iframes, sub-resources and form posts. A tool that forgot a check still cannot leave the policy.
- **Isolation.** Each session is its own `BrowserContext` (separate cookies and storage). Ephemeral sessions share one browser process. Persistent profiles get a dedicated process.

## Prerequisites

- **Node.js 20.19+** (developed on Node 24)
- npm
- About 500 MB of disk space for Playwright's Chromium build

## Installation

```bash
git clone <this repository> browser-automation-mcp
cd browser-automation-mcp
npm install
npx playwright install chromium     # or: npm run install-browsers
```

On Linux CI or container images, install the system libraries as well: `npx playwright install --with-deps chromium`.

## Building and running

```bash
npm run build        # compile TypeScript to dist/
npm start            # node dist/index.js (speaks MCP on stdin/stdout)
npm run dev          # run from source with tsx
npm test             # unit + integration tests (real headless Chromium)
npm run smoke        # spawn dist/index.js and drive it with a real MCP client over stdio
```

The server is meant to be launched by an MCP client, not used interactively. To explore it by hand, use the MCP Inspector:

```bash
npm run inspect      # npx @modelcontextprotocol/inspector node dist/index.js
```

> stdout carries the MCP protocol. The server writes all logs to stderr and to log files, never to stdout.

## Connecting to Claude Desktop

Edit the Claude Desktop config file:

- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "browser": {
      "command": "node",
      "args": ["C:\\path\\to\\browser-automation-mcp\\dist\\index.js"],
      "env": {
        "BROWSER_MCP_HEADLESS": "false",
        "BROWSER_MCP_ALLOWED_DOMAINS": "example.com,wikipedia.org"
      }
    }
  }
}
```

On macOS or Linux, use a POSIX path such as `"/Users/you/browser-automation-mcp/dist/index.js"`. Restart Claude Desktop afterwards. The tools appear under the server name `browser`.

Relative paths (screenshots, logs, auth storage) resolve against the project directory, not the client's working directory. Results therefore land in the same place however the client launches the server.

## Connecting to other MCP clients

Any client that can launch a stdio server works. The command is always `node /absolute/path/to/dist/index.js`, and configuration is passed through environment variables.

**Claude Code**

```bash
claude mcp add browser -e BROWSER_MCP_HEADLESS=false -- node /absolute/path/to/browser-automation-mcp/dist/index.js
```

**VS Code** (`.vscode/mcp.json`)

```json
{
  "servers": {
    "browser": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/browser-automation-mcp/dist/index.js"],
      "env": { "BROWSER_MCP_HEADLESS": "true" }
    }
  }
}
```

**Cursor** (`~/.cursor/mcp.json`) and most other clients use the same `mcpServers` shape as Claude Desktop.

**Programmatic** (TypeScript SDK v2):

```ts
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const client = new Client({ name: 'my-app', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: 'node', args: ['/path/to/dist/index.js'] }));
const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com' } });
```

[`scripts/smoke-client.mjs`](scripts/smoke-client.mjs) is a complete working example.

## Configuration

Configuration comes from four layers. Each layer overrides the one before it:

1. Built-in defaults (secure by default)
2. A JSON config file: `$BROWSER_MCP_CONFIG`, or `browser-mcp.config.json` in the project root if it exists. See [`config.example.json`](config.example.json).
3. Environment variables, including an optional `.env` in the project root. See [`.env.example`](.env.example).
4. Variables set by the MCP client in its `env` block. These take precedence over `.env`.

The configuration is validated at startup. Invalid values stop the server with a precise message, for example:

```
[browser-automation-mcp] Invalid configuration:
✖ Browser launch argument "--remote-debugging-port" is considered unsafe. Set browser.allowUnsafeArgs=true to permit it.
  → at browser.args
```

| Setting (file path) | Environment variable | Default | Description |
|---|---|---|---|
| `browser.type` | `BROWSER_MCP_BROWSER` | `chromium` | `chromium`, `firefox` or `webkit` |
| `browser.headless` | `BROWSER_MCP_HEADLESS` | `true` | `false` shows the browser window |
| `browser.channel` | `BROWSER_MCP_CHANNEL` | – | Branded Chromium build: `chrome`, `msedge` |
| `browser.executablePath` | `BROWSER_MCP_EXECUTABLE_PATH` | – | Custom browser binary |
| `browser.args` | `BROWSER_MCP_BROWSER_ARGS` | `[]` | Extra launch flags (comma-separated in env). Unsafe flags are rejected |
| `browser.allowUnsafeArgs` | `BROWSER_MCP_ALLOW_UNSAFE_ARGS` | `false` | Permit flags such as `--no-sandbox` |
| `browser.slowMoMs` | `BROWSER_MCP_SLOWMO_MS` | `0` | Slow every action down (useful in headed mode) |
| `browser.viewport` | `BROWSER_MCP_VIEWPORT` | `1280x800` | Default viewport |
| `browser.locale` / `timezoneId` / `userAgent` | `BROWSER_MCP_LOCALE` / `_TIMEZONE` / `_USER_AGENT` | – | Context emulation |
| `browser.ignoreHttpsErrors` | `BROWSER_MCP_IGNORE_HTTPS_ERRORS` | `false` | Accept invalid certificates |
| `timeouts.defaultMs` | `BROWSER_MCP_DEFAULT_TIMEOUT_MS` | `10000` | Element actions and waits |
| `timeouts.navigationMs` | `BROWSER_MCP_NAVIGATION_TIMEOUT_MS` | `30000` | Navigations |
| `timeouts.maxMs` | `BROWSER_MCP_MAX_TIMEOUT_MS` | `120000` | Upper bound for any `timeoutMs` a client requests |
| `sessions.idleTimeoutMs` | `BROWSER_MCP_SESSION_IDLE_TIMEOUT_MS` | `1800000` | Close idle sessions (`0` = never) |
| `sessions.maxSessions` | `BROWSER_MCP_MAX_SESSIONS` | `5` | Concurrent sessions |
| `sessions.maxTabsPerSession` | `BROWSER_MCP_MAX_TABS_PER_SESSION` | `20` | Tabs per session (excess popups are closed) |
| `sessions.autoCreate` | `BROWSER_MCP_AUTO_CREATE_SESSION` | `true` | Create a default session on first use |
| `paths.screenshotDir` | `BROWSER_MCP_SCREENSHOT_DIR` | `screenshots` | |
| `paths.downloadDir` | `BROWSER_MCP_DOWNLOAD_DIR` | `downloads` | |
| `paths.authStorageDir` | `BROWSER_MCP_AUTH_STORAGE_DIR` | `storage/auth` | Saved authentication states |
| `paths.userDataDir` | `BROWSER_MCP_USER_DATA_DIR` | `storage/profiles` | Persistent browser profiles |
| `paths.uploadDirs` | `BROWSER_MCP_UPLOAD_DIRS` | `["uploads"]` | The only places files may be uploaded from |
| `paths.logDir` | `BROWSER_MCP_LOG_DIR` | `logs` | |
| `output.maxTextChars` | `BROWSER_MCP_MAX_TEXT_CHARS` | `20000` | Cap for text and snapshot output |
| `output.maxHtmlChars` | `BROWSER_MCP_MAX_HTML_CHARS` | `50000` | Cap for HTML output |
| `output.maxElements` | `BROWSER_MCP_MAX_ELEMENTS` | `150` | Cap for interactive-element listings |
| `output.inlineScreenshotMaxBytes` | `BROWSER_MCP_INLINE_SCREENSHOT_MAX_BYTES` | `1500000` | Larger screenshots are only saved to disk |
| `logging.level` | `BROWSER_MCP_LOG_LEVEL` | `info` | `fatal` … `trace`, `silent` |
| `logging.file` / `stderr` | `BROWSER_MCP_LOG_FILE` / `_LOG_STDERR` | `true` / `true` | Log sinks |
| `logging.maxFileSize` / `maxFiles` | `BROWSER_MCP_LOG_MAX_SIZE` / `_LOG_MAX_FILES` | `10m` / `10` | Rotation and retention |
| `logging.rotateFrequency` | – | `daily` | `daily` or `hourly` |
| `permissions.*` | see [Permission configuration](#permission-configuration) | | |

Relative paths in the config file resolve against the file's directory. Relative paths from environment variables and defaults resolve against the project root.

## Headless and headed execution

- **Headless** (default, `BROWSER_MCP_HEADLESS=true`): no window. Use it for background and automated work.
- **Headed** (`BROWSER_MCP_HEADLESS=false`): a real browser window you can watch, which helps with debugging and with logins where you type passwords or MFA codes yourself. Add `BROWSER_MCP_SLOWMO_MS=250` to follow along more easily. `browser_switch_tab` brings the chosen tab to the front.

Chromium is the default and primary target. Set `BROWSER_MCP_BROWSER=firefox` or `webkit` after `npx playwright install firefox webkit`. A branded Chrome or Edge can be used with `BROWSER_MCP_CHANNEL=chrome` or `msedge`.

Launch arguments are validated. Flags that weaken isolation or expose the browser to other processes are refused unless `allowUnsafeArgs` is set: `--remote-debugging-port`, `--disable-web-security`, `--no-sandbox`, `--user-data-dir`, `--load-extension` and others.

## Tools

Most tools accept optional `sessionId` and `tabId`:

- With no `sessionId`, the tool uses the only open session. If no session exists, it creates one (`autoCreate`).
- With no `tabId`, the tool uses the session's active tab.
- `timeoutMs` is capped by `timeouts.maxMs`.

Results carry `structuredContent` and a JSON text copy. Errors come back as `isError` results with a code, a message and a hint, for example `ELEMENT_NOT_FOUND`, `PERMISSION_DENIED`, `TIMEOUT`, `SESSION_NOT_FOUND` or `LIMIT_REACHED`.

### Element targets

Interaction and inspection tools take a `target` object with exactly one strategy. Prefer the user-facing ones:

| Field | Example | Playwright equivalent |
|---|---|---|
| `role` (+ `name`) | `{"role": "button", "name": "Sign in"}` | `getByRole` |
| `label` | `{"label": "Email"}` | `getByLabel` |
| `placeholder` | `{"placeholder": "Search"}` | `getByPlaceholder` |
| `text` | `{"text": "Accept cookies"}` | `getByText` |
| `testId` | `{"testId": "submit-btn"}` | `getByTestId` |
| `altText` / `title` | `{"altText": "Company logo"}` | `getByAltText` / `getByTitle` |
| `selector` | `{"selector": "#main .card:nth-child(2)"}` | `locator` (CSS or Playwright selector, used as a fallback) |

You can add modifiers to any of these:

- `exact: true` turns on exact, case-sensitive matching.
- `nth` picks one match (0-based, `-1` = last).
- `frame` is a CSS selector for an iframe to search inside.

If several elements match and `nth` is not set, the tool refuses and tells you how many matched. It never clicks an arbitrary one. `browser_get_interactive_elements` returns a ready-made `locator` object for each element.

### Sessions

| Tool | Parameters | Description |
|---|---|---|
| `browser_create_session` | `name?`, `authProfile?`, `persistentProfile?`, `viewport?`, `url?` | New isolated session with one tab |
| `browser_list_sessions` | – | Live sessions, tab counts, idle expiry |
| `browser_get_session` | `sessionId?` | Session details with tabs |
| `browser_close_session` | `sessionId` | Close a session and its tabs |

### Tabs

| Tool | Parameters | Description |
|---|---|---|
| `browser_new_tab` | `sessionId?`, `url?` | Open a tab (becomes active) |
| `browser_list_tabs` | `sessionId?` | Tabs with id, URL, title, active flag, opener |
| `browser_get_active_tab` | `sessionId?` | The active tab |
| `browser_switch_tab` | `sessionId?`, `tabId` | Make a tab active |
| `browser_close_tab` | `sessionId?`, `tabId` | Close one tab |

### Navigation

| Tool | Parameters | Description |
|---|---|---|
| `browser_navigate` | `url`, `waitUntil?`, `timeoutMs?` | Go to a URL (policy-checked). Returns status, final URL, title |
| `browser_back` / `browser_forward` | `waitUntil?`, `timeoutMs?` | History navigation |
| `browser_reload` | `waitUntil?`, `timeoutMs?` | Reload |
| `browser_wait` | one of `target` (+`state`), `text`, `urlPattern`, `loadState`, `durationMs`; `timeoutMs?` | Wait for a condition. A fixed pause is a last resort |
| `browser_get_page_info` | – | URL, title, ready state, viewport, scroll, recent dialogs |

`waitUntil` is one of `load` (default), `domcontentloaded`, `networkidle` or `commit`.

### Interaction

| Tool | Parameters | Description |
|---|---|---|
| `browser_click` | `target`, `button?`, `clickCount?`, `modifiers?`, `force?` | Click (auto-waits for actionability) |
| `browser_type` | `target`, `text`, `delayMs?`, `clear?` | Type key by key |
| `browser_fill` | `target`, `value`, `submit?` | Set a field's value. `submit` presses Enter |
| `browser_select_option` | `target`, one of `values`, `labels`, `indices` | Choose option(s) in a `<select>` |
| `browser_press_key` | `key`, `target?` | Key or chord, e.g. `Enter`, `Control+A`, `ArrowDown` |
| `browser_hover` | `target` | Hover (menus, tooltips) |
| `browser_scroll` | `target?` or `direction?` + `amount?` | Scroll an element into view, by an amount, or to `top`/`bottom` |
| `browser_upload_file` | `target`, `files` | Upload from `paths.uploadDirs` only |
| `browser_handle_dialogs` | `mode` (`accept`/`dismiss`), `promptText?` | How alert, confirm and prompt dialogs are answered |
| `browser_evaluate` | `script` | Run JavaScript in the page. Off by default |

Typed and filled values are never echoed back or logged.

### Inspection

| Tool | Parameters | Description |
|---|---|---|
| `browser_get_text` | `target?`, `maxChars?` | Visible text, whitespace-normalized and truncated |
| `browser_snapshot` | `target?`, `maxChars?` | Accessibility tree (ARIA snapshot): compact page structure |
| `browser_get_interactive_elements` | `within?`, `limit?` | Visible controls with role, name, state and a suggested locator |
| `browser_get_element_attributes` | `target` | Attributes, text, visible, enabled, editable, checked, bounding box |
| `browser_get_html` | `target?`, `outer?`, `stripScripts?`, `maxChars?` | Raw HTML when you ask for it explicitly (bounded) |
| `browser_list_downloads` | – | Downloaded or blocked files |

Password field values are never returned by any inspection tool.

### Screenshots

| Tool | Parameters | Description |
|---|---|---|
| `browser_screenshot` | `fullPage?`, `target?`, `format?` (`png`/`jpeg`), `quality?`, `name?`, `inline?` | Save to `paths.screenshotDir` and return the image inline when small enough |
| `browser_list_screenshots` | `limit?` | Saved screenshots with resource URIs |

### Authentication

| Tool | Parameters | Description |
|---|---|---|
| `browser_save_auth_state` | `profile`, `sessionId?`, `includeIndexedDb?`, `overwrite?` | Save cookies and storage under a profile name |
| `browser_list_auth_states` | – | Profiles with cookie counts and domains (no values) |
| `browser_delete_auth_state` | `profile` | Delete a profile |

### Monitoring

| Tool | Parameters | Description |
|---|---|---|
| `browser_get_logs` | `limit?`, `sessionId?`, `tool?`, `status?`, `kind?` | Recent execution records |
| `browser_get_console` | `tabId?`, `limit?`, `types?` | Console messages and page errors from a tab |
| `browser_get_security_events` | `sessionId?`, `limit?` | Requests and navigations blocked by policy |
| `browser_server_status` | `includeConfig?` | Uptime, browser state, sessions, effective capabilities |

## Resources and prompts

The server exposes resources only where they give a client useful context without a tool call:

| Resource | Content |
|---|---|
| `browser://permissions` | Effective capabilities and policy, so the model knows its limits up front |
| `browser://sessions` | Live sessions and tabs |
| `browser://logs/recent` | Last 100 execution records |
| `browser://screenshots/{file}` | Saved screenshots (listed, readable as images) |

Prompts encode safe workflows:

| Prompt | Arguments | Purpose |
|---|---|---|
| `login_and_save_auth` | `url`, `profile` | Human-in-the-loop login (the user types secrets and MFA in the browser), then save the state |
| `inspect_page` | `url`, `focus?` | Structured page review using snapshot, elements, screenshot and console |
| `fill_form` | `url`, `data`, `submit?` | Fill and verify a form. Stops before submitting unless told otherwise |

## Authentication setup

Two mechanisms are available.

**1. Saved storage state** (recommended): cookies and localStorage, optionally IndexedDB, are saved as one JSON file per profile.

1. Run the server headed (`BROWSER_MCP_HEADLESS=false`).
2. Ask the assistant to open the login page, or use the `login_and_save_auth` prompt.
3. **Type your password, MFA code and any CAPTCHA directly in the browser window.** Do not paste secrets into the chat. The server does not try to bypass MFA, CAPTCHA or other access controls.
4. Save with `browser_save_auth_state {"profile": "work-portal"}`.
5. Later sessions start logged in: `browser_create_session {"authProfile": "work-portal"}`.

Each profile is separate, so different sessions can be logged in as different accounts at once. State files are written atomically to `paths.authStorageDir` with owner-only permissions where the OS supports them. Tools only ever return summaries (cookie counts and domains), never cookie values or tokens.

**2. Persistent profiles**: `browser_create_session {"persistentProfile": "research"}` uses a real on-disk browser profile under `paths.userDataDir`. Cache, history, localStorage and persistent cookies all carry over between runs. A profile can be open in only one session at a time.

## Permission configuration

Permissions are enforced by the server, not by instructions to the model.

| Setting | Env | Default | Effect when restrictive |
|---|---|---|---|
| `readOnly` | `BROWSER_MCP_READ_ONLY` | `false` | Blocks clicks, typing, selects, key presses, uploads, JS, downloads and auth writes. Non-GET requests are blocked at the network layer. Navigation, inspection, scrolling, hovering and screenshots still work |
| `allowNavigation` | `BROWSER_MCP_ALLOW_NAVIGATION` | `true` | Navigation tools refused |
| `allowInteraction` | `BROWSER_MCP_ALLOW_INTERACTION` | `true` | All interaction refused |
| `allowFormSubmission` | `BROWSER_MCP_ALLOW_FORM_SUBMISSION` | `true` | Submit buttons and Enter-to-submit refused. Form POST navigations blocked in the network layer |
| `allowScreenshots` | `BROWSER_MCP_ALLOW_SCREENSHOTS` | `true` | Screenshots refused |
| `allowDownloads` | `BROWSER_MCP_ALLOW_DOWNLOADS` | **`false`** | Downloads cancelled (recorded as `blocked`) |
| `allowUploads` | `BROWSER_MCP_ALLOW_UPLOADS` | **`false`** | Uploads refused. When on, only files inside `paths.uploadDirs` are accepted (symlinks are resolved) |
| `allowJavaScriptExecution` | `BROWSER_MCP_ALLOW_JS_EXECUTION` | **`false`** | `browser_evaluate` refused |
| `allowHtmlAccess` | `BROWSER_MCP_ALLOW_HTML_ACCESS` | `true` | `browser_get_html` refused |
| `allowAuthStateManagement` | `BROWSER_MCP_ALLOW_AUTH_STATE` | `true` | Saving, loading and deleting auth state refused |

### Domain policy (`permissions.domains`)

| Setting | Env | Default | Notes |
|---|---|---|---|
| `allowedDomains` | `BROWSER_MCP_ALLOWED_DOMAINS` | `[]` (any public host) | When set, top-level navigation is limited to these hosts. `example.com` also matches subdomains. `*.example.com` matches subdomains only |
| `blockedDomains` | `BROWSER_MCP_BLOCKED_DOMAINS` | `[]` | Blocked for navigation **and** every sub-resource request. Overrides the allow list |
| `allowLocalhost` | `BROWSER_MCP_ALLOW_LOCALHOST` | **`false`** | `localhost`, `*.localhost`, 127.0.0.0/8, `::1`, 0.0.0.0 |
| `allowPrivateNetwork` | `BROWSER_MCP_ALLOW_PRIVATE_NETWORK` | **`false`** | 10/8, 172.16/12, 192.168/16, 169.254/16 (cloud metadata), 100.64/10, fc00::/7, fe80::/10, `*.local`, `*.internal`, … |
| `allowFileUrls` | `BROWSER_MCP_ALLOW_FILE_URLS` | **`false`** | `file://` |
| `resolveDns` | `BROWSER_MCP_RESOLVE_DNS` | `true` | Rejects public names that resolve to loopback or private addresses (e.g. `127.0.0.1.nip.io`) |

Only `http:` and `https:` can be navigated to. URLs with embedded credentials are refused. Obfuscated IP forms such as `http://2130706433/` and `http://0x7f.1/` are normalized and caught.

The policy applies to every request a page makes, not just to `browser_navigate`. That covers link clicks, scripts, iframes, sub-resources and **each redirect hop**: navigation responses are fetched without following redirects, and the `Location` target is checked before the browser sees it. Blocked requests appear in `browser_get_security_events` and in the logs.

### Sensitive actions (`permissions.sensitiveActions`)

Actions listed in `requireConfirmation` need approval from outside the model:

- Default list: `evaluate`, `upload`, `save_auth_state`, `delete_auth_state`.
- `submit` can be added to require approval for every form submission.

The approval mode is set by `confirmation` (`BROWSER_MCP_CONFIRMATION_MODE`):

- **`elicit`** (default): the server asks the human through the client's elicitation UI. On 2025-era connections it sends an `elicitation/create` request. On 2026-07-28 connections it returns an `input_required` result. If the client doesn't support elicitation, the action is refused.
- **`deny`**: sensitive actions are always refused.
- **`allow`**: the operator pre-authorizes them. Use this only for trusted, supervised setups.

Tool arguments can never grant approval, because the model controls them.

### Example: locked-down research assistant

```json
{
  "permissions": {
    "readOnly": true,
    "allowHtmlAccess": false,
    "domains": { "allowedDomains": ["wikipedia.org", "arxiv.org"] }
  }
}
```

### Example: testing a local app

```bash
BROWSER_MCP_ALLOW_LOCALHOST=true
BROWSER_MCP_ALLOWED_DOMAINS=localhost,127.0.0.1
BROWSER_MCP_ALLOW_JS_EXECUTION=true
BROWSER_MCP_HEADLESS=false
```

## Security considerations

- **Page content is untrusted input.** Text, HTML and accessibility output can contain instructions aimed at the AI (prompt injection). Treat the permission system as the real boundary and keep it as tight as the task allows: an allow list, read-only mode, JS off.
- **Secrets stay out of logs.** Tool arguments are sanitized before logging: `value`, `text`, `script`, `files` and similar fields are replaced with `[REDACTED]`. URLs are logged without query strings or fragments. Pino redaction is a second layer. Password values are never returned by inspection tools.
- **Auth state files are credentials.** Anyone who can read `storage/auth/*.json` can impersonate those sessions. Keep the directory private (it is git-ignored), and delete profiles you no longer need.
- **No credentials in source or config.** The server never needs them: logins happen in the browser.
- **The browser stays local.** Remote-debugging flags are refused by default, so no other process can attach to the browser.
- **Known limitations:**
  - DNS checks run in the server process, and the browser resolves names on its own afterwards. A DNS-rebinding attacker could in theory answer differently the second time. For strong guarantees, use `allowedDomains`.
  - WebSocket connections opened by pages are not intercepted by the request router.
  - Navigation responses are buffered while their redirects are checked, so very large documents loaded directly as a page use more memory.

## Logging and monitoring

- **Structured JSON logs** (pino) go to stderr and to rotating files `logs/browser-mcp.N.log`, rotated by size (`maxFileSize`) and time (`rotateFrequency`), keeping `maxFiles` files.
- Every tool call records: timestamp, tool, session id, tab id, status (`success`, `error`, `denied`, `awaiting_confirmation`), duration, error code and message, and sanitized arguments.
- Lifecycle events: browser launched, disconnected or closed; session created, closed, lost or idle-expired; tab crashed; downloads; server start and shutdown.
- Security events: every blocked request or navigation, with its reason.
- Query recent records from the client with `browser_get_logs`, or read `browser://logs/recent`.

Example log line:

```json
{"level":"info","time":"2026-12-18T03:10:58.941Z","service":"browser-automation-mcp","event":"tool_call","tool":"browser_fill","sessionId":"s_ec6515ac23","tabId":"t1","status":"success","durationMs":31,"msg":"browser_fill success"}
```

## Example workflows

**Research a page**

> "Open https://en.wikipedia.org/wiki/Model_Context_Protocol and summarize it."

Calls: `browser_navigate` → `browser_snapshot` → `browser_get_text`

**Fill a form without submitting**

> "On https://example.com/contact fill name 'Ada', email 'ada@example.com', topic 'Billing', but don't send."

Calls: `browser_navigate` → `browser_get_interactive_elements {"within": {"selector": "form"}}` → `browser_fill {"target": {"label": "Name"}, "value": "Ada"}` → `browser_select_option {"target": {"label": "Topic"}, "labels": ["Billing"]}` → `browser_get_interactive_elements` (verify)

**Log in once, reuse later**

1. Prompt `login_and_save_auth` with `url=https://portal.example.com/login`, `profile=portal`.
2. You complete the password and MFA steps in the headed window, then the assistant calls `browser_save_auth_state`.
3. Next time: `browser_create_session {"authProfile": "portal", "url": "https://portal.example.com/dashboard"}`.

**Compare two pages side by side**

Calls: `browser_create_session` → `browser_new_tab {"url": "https://a.example"}` → `browser_new_tab {"url": "https://b.example"}` → `browser_screenshot {"tabId": "t2"}` and `browser_screenshot {"tabId": "t3"}`

**Debug a broken page**

Calls: `browser_navigate` → `browser_get_console {"types": ["error", "pageerror"]}` → `browser_screenshot {"fullPage": true}` → `browser_get_security_events` (in case the policy blocked something the page needs)

## Testing

```bash
npm test
```

- **Unit tests** cover configuration layering and validation, the URL/IP/domain validator, the permission manager, and log redaction.
- **Integration tests** run the full stack: real configuration, real headless Chromium, the production `serveStdio` entry over an in-memory transport, and an MCP client. They run against a local fixture website, so no external network is needed. Topics:
  - session lifecycle, isolation, limits, idle expiry and browser-crash recovery
  - tabs and popups
  - navigation, waits, interactions and dialogs
  - DOM inspection, screenshots and resources
  - auth state save/restore and persistent profiles
  - permission enforcement: domains, redirects, read-only mode, form posts, uploads, downloads, JS
  - human confirmation through elicitation on both protocol eras
  - log redaction
- `npm run smoke` spawns the built server and talks to it over real stdio (`--modern` for the 2026-07-28 era).

Test files run one at a time. Several Chromium instances starting at the same moment can delay first navigations on some machines.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `BROWSER_LAUNCH_FAILED … Executable doesn't exist` | `npx playwright install chromium` (on Linux add `--with-deps`) |
| Server not showing in Claude Desktop | Use an absolute path to `dist/index.js`, run `npm run build`, restart the client, and check the client's MCP logs (stderr of the server appears there) |
| Server exits immediately with a configuration message | Fix the named setting. Validation errors are printed to stderr |
| `PERMISSION_DENIED … localhost/loopback` | Local targets are blocked by default. Set `BROWSER_MCP_ALLOW_LOCALHOST=true` (and `ALLOW_PRIVATE_NETWORK` for LAN hosts) |
| `PERMISSION_DENIED … not in the allowed domain list` | Add the host to `allowedDomains`. Remember that redirects to other hosts are checked too |
| `CONFIRMATION_DENIED … does not support elicitation` | The client can't show confirmation prompts. Either leave the action disabled, remove it from `requireConfirmation`, or set `confirmation: "allow"` in a supervised setup |
| `ELEMENT_NOT_FOUND` | Inspect with `browser_get_interactive_elements` or `browser_snapshot` and use the suggested locator. Content may also be inside an iframe (`frame`) |
| `… elements match …` | Make the locator specific (`role` + `name` + `exact: true`) or add `nth` |
| `TIMEOUT` on navigation | Increase `timeoutMs` or `BROWSER_MCP_NAVIGATION_TIMEOUT_MS`, or use `waitUntil: "domcontentloaded"` for slow pages |
| `Persistent profile … in use` | Another session (or a stray browser) holds that profile directory. Close it or use another name |
| Nothing appears in `logs/` | Check `BROWSER_MCP_LOG_FILE` and that the directory is writable. Logs always go to stderr too |
| Session vanished | It probably idle-expired (`SESSION_IDLE_TIMEOUT_MS`), or the browser crashed. `browser_get_logs {"kind": "lifecycle"}` tells you which |

## Project structure

```
src/
  index.ts                 stdio entry point and process lifecycle
  server.ts                MCP server factory (tools, resources, prompts)
  app.ts                   transport-independent core services
  config/                  zod schemas, file/env loading, permissions schema
  browser/                 browser-manager, session-manager, session, tab-manager,
                           browser-context (network policy), navigation, locator,
                           dom-inspector, auth-store
  security/                domain-validator, permission-manager, sensitive-action-guard
  tools/<category>/        sessions, tabs, navigation, interaction, inspection,
                           screenshots, authentication, monitoring (+ registry, results)
  resources/ prompts/      MCP resources and prompts
  logging/                 pino logger with rotation, execution log
  utils/ types/
tests/
  unit/ integration/ helpers/ (fixture website, in-process harness)
scripts/smoke-client.mjs   real stdio end-to-end check
```

## License

MIT
