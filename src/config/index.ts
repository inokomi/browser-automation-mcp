import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { PermissionsSchema, SENSITIVE_ACTIONS, ConfirmationModeSchema } from './permissions.js';

/** Package root (works from both `src/config` and `dist/config`). */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const BROWSER_TYPES = ['chromium', 'firefox', 'webkit'] as const;
export type BrowserType = (typeof BROWSER_TYPES)[number];

/**
 * Launch flags that weaken browser isolation or expose the browser to other processes.
 * They are rejected unless `browser.allowUnsafeArgs` is set explicitly.
 */
export const UNSAFE_BROWSER_ARGS = [
  '--remote-debugging-port',
  '--remote-debugging-pipe',
  '--remote-debugging-address',
  '--remote-allow-origins',
  '--disable-web-security',
  '--disable-site-isolation-trials',
  '--allow-file-access-from-files',
  '--allow-running-insecure-content',
  '--user-data-dir',
  '--load-extension',
  '--disable-extensions-except',
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--ignore-certificate-errors',
];

const BrowserSchema = z
  .object({
    type: z.enum(BROWSER_TYPES).default('chromium'),
    headless: z.boolean().default(true),
    /** Optional branded channel, e.g. `chrome` or `msedge` (Chromium only). */
    channel: z.string().min(1).optional(),
    executablePath: z.string().min(1).optional(),
    args: z.array(z.string().min(1)).default([]),
    allowUnsafeArgs: z.boolean().default(false),
    slowMoMs: z.number().int().min(0).max(5_000).default(0),
    viewport: z
      .object({
        width: z.number().int().min(200).max(7_680),
        height: z.number().int().min(200).max(4_320),
      })
      .default({ width: 1280, height: 800 }),
    locale: z.string().min(2).optional(),
    timezoneId: z.string().min(1).optional(),
    userAgent: z.string().min(1).optional(),
    ignoreHttpsErrors: z.boolean().default(false),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.allowUnsafeArgs) return;
    for (const arg of b.args) {
      const flag = arg.split('=')[0]!.toLowerCase();
      if (UNSAFE_BROWSER_ARGS.includes(flag)) {
        ctx.addIssue({
          code: 'custom',
          path: ['args'],
          message: `Browser launch argument "${flag}" is considered unsafe. Set browser.allowUnsafeArgs=true to permit it.`,
        });
      }
    }
    if (b.channel && b.type !== 'chromium') {
      ctx.addIssue({ code: 'custom', path: ['channel'], message: 'browser.channel is only supported for chromium' });
    }
  });

const TimeoutsSchema = z
  .object({
    /** Default timeout for element actions (click, fill, waits). */
    defaultMs: z.number().int().min(100).max(300_000).default(10_000),
    /** Default timeout for navigations. */
    navigationMs: z.number().int().min(100).max(600_000).default(30_000),
    /** Upper bound on any timeout or explicit wait an AI client may request. */
    maxMs: z.number().int().min(1_000).max(600_000).default(120_000),
  })
  .strict();

const SessionsSchema = z
  .object({
    /** Sessions idle longer than this are closed automatically. 0 disables. */
    idleTimeoutMs: z.number().int().min(0).default(30 * 60_000),
    maxSessions: z.number().int().min(1).max(100).default(5),
    maxTabsPerSession: z.number().int().min(1).max(200).default(20),
    /** When a tool omits sessionId and no session exists, create a default one. */
    autoCreate: z.boolean().default(true),
  })
  .strict();

const PathsSchema = z
  .object({
    screenshotDir: z.string().default('screenshots'),
    downloadDir: z.string().default('downloads'),
    authStorageDir: z.string().default('storage/auth'),
    userDataDir: z.string().default('storage/profiles'),
    /** Directories files may be uploaded from. Uploads outside them are refused. */
    uploadDirs: z.array(z.string()).default(['uploads']),
    logDir: z.string().default('logs'),
  })
  .strict();

const OutputSchema = z
  .object({
    maxTextChars: z.number().int().min(500).max(1_000_000).default(20_000),
    maxHtmlChars: z.number().int().min(500).max(2_000_000).default(50_000),
    maxElements: z.number().int().min(10).max(5_000).default(150),
    /** Screenshots larger than this are saved to disk but not inlined in the tool result. */
    inlineScreenshotMaxBytes: z.number().int().min(0).max(20_000_000).default(1_500_000),
  })
  .strict();

const LoggingSchema = z
  .object({
    level: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    /** Write rotating JSON log files to paths.logDir in addition to stderr. */
    file: z.boolean().default(true),
    /** Also write JSON logs to stderr (never stdout: stdout carries the MCP protocol). */
    stderr: z.boolean().default(true),
    maxFileSize: z.string().regex(/^\d+[kmg]?$/i, 'use e.g. "10m", "500k"').default('10m'),
    maxFiles: z.number().int().min(1).max(1_000).default(10),
    rotateFrequency: z.enum(['daily', 'hourly']).default('daily'),
    /** Recent execution records kept in memory for browser_get_logs. */
    recentEntries: z.number().int().min(10).max(100_000).default(1_000),
  })
  .strict();

export const ConfigSchema = z
  .object({
    browser: BrowserSchema.prefault({}),
    timeouts: TimeoutsSchema.prefault({}),
    sessions: SessionsSchema.prefault({}),
    paths: PathsSchema.prefault({}),
    output: OutputSchema.prefault({}),
    logging: LoggingSchema.prefault({}),
    permissions: PermissionsSchema.prefault({}),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

type Json = Record<string, unknown>;

function isPlainObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep-merge plain objects; arrays and scalars from `b` replace those in `a`. */
export function deepMerge(a: Json, b: Json): Json {
  const out: Json = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k] as Json, v) : v;
  }
  return out;
}

function setPath(obj: Json, dotted: string, value: unknown): void {
  const keys = dotted.split('.');
  let cur = obj;
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(cur[key])) cur[key] = {};
    cur = cur[key] as Json;
  }
  cur[keys.at(-1)!] = value;
}

const parseBool = (name: string, raw: string): boolean => {
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new ConfigError(`Environment variable ${name} must be a boolean (true/false), got "${raw}"`);
};
const parseInt10 = (name: string, raw: string): number => {
  const n = Number(raw.trim());
  if (!Number.isInteger(n)) throw new ConfigError(`Environment variable ${name} must be an integer, got "${raw}"`);
  return n;
};
const parseList = (_name: string, raw: string): string[] =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const parseString = (_name: string, raw: string): string => raw.trim();
const parseViewport = (name: string, raw: string) => {
  const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
  if (!m) throw new ConfigError(`Environment variable ${name} must look like 1280x800, got "${raw}"`);
  return { width: Number(m[1]), height: Number(m[2]) };
};
const parseEnum =
  (values: readonly string[]) =>
  (name: string, raw: string): string => {
    const v = raw.trim().toLowerCase();
    if (!values.includes(v)) throw new ConfigError(`Environment variable ${name} must be one of ${values.join(', ')}, got "${raw}"`);
    return v;
  };

/** Environment variable → config path mapping. All variables use the BROWSER_MCP_ prefix. */
export const ENV_MAP: Record<string, [string, (name: string, raw: string) => unknown]> = {
  BROWSER_MCP_BROWSER: ['browser.type', parseEnum(BROWSER_TYPES)],
  BROWSER_MCP_HEADLESS: ['browser.headless', parseBool],
  BROWSER_MCP_CHANNEL: ['browser.channel', parseString],
  BROWSER_MCP_EXECUTABLE_PATH: ['browser.executablePath', parseString],
  BROWSER_MCP_BROWSER_ARGS: ['browser.args', parseList],
  BROWSER_MCP_ALLOW_UNSAFE_ARGS: ['browser.allowUnsafeArgs', parseBool],
  BROWSER_MCP_SLOWMO_MS: ['browser.slowMoMs', parseInt10],
  BROWSER_MCP_VIEWPORT: ['browser.viewport', parseViewport],
  BROWSER_MCP_LOCALE: ['browser.locale', parseString],
  BROWSER_MCP_TIMEZONE: ['browser.timezoneId', parseString],
  BROWSER_MCP_USER_AGENT: ['browser.userAgent', parseString],
  BROWSER_MCP_IGNORE_HTTPS_ERRORS: ['browser.ignoreHttpsErrors', parseBool],

  BROWSER_MCP_DEFAULT_TIMEOUT_MS: ['timeouts.defaultMs', parseInt10],
  BROWSER_MCP_NAVIGATION_TIMEOUT_MS: ['timeouts.navigationMs', parseInt10],
  BROWSER_MCP_MAX_TIMEOUT_MS: ['timeouts.maxMs', parseInt10],

  BROWSER_MCP_SESSION_IDLE_TIMEOUT_MS: ['sessions.idleTimeoutMs', parseInt10],
  BROWSER_MCP_MAX_SESSIONS: ['sessions.maxSessions', parseInt10],
  BROWSER_MCP_MAX_TABS_PER_SESSION: ['sessions.maxTabsPerSession', parseInt10],
  BROWSER_MCP_AUTO_CREATE_SESSION: ['sessions.autoCreate', parseBool],

  BROWSER_MCP_SCREENSHOT_DIR: ['paths.screenshotDir', parseString],
  BROWSER_MCP_DOWNLOAD_DIR: ['paths.downloadDir', parseString],
  BROWSER_MCP_AUTH_STORAGE_DIR: ['paths.authStorageDir', parseString],
  BROWSER_MCP_USER_DATA_DIR: ['paths.userDataDir', parseString],
  BROWSER_MCP_UPLOAD_DIRS: ['paths.uploadDirs', parseList],
  BROWSER_MCP_LOG_DIR: ['paths.logDir', parseString],

  BROWSER_MCP_MAX_TEXT_CHARS: ['output.maxTextChars', parseInt10],
  BROWSER_MCP_MAX_HTML_CHARS: ['output.maxHtmlChars', parseInt10],
  BROWSER_MCP_MAX_ELEMENTS: ['output.maxElements', parseInt10],
  BROWSER_MCP_INLINE_SCREENSHOT_MAX_BYTES: ['output.inlineScreenshotMaxBytes', parseInt10],

  BROWSER_MCP_LOG_LEVEL: ['logging.level', parseString],
  BROWSER_MCP_LOG_FILE: ['logging.file', parseBool],
  BROWSER_MCP_LOG_STDERR: ['logging.stderr', parseBool],
  BROWSER_MCP_LOG_MAX_SIZE: ['logging.maxFileSize', parseString],
  BROWSER_MCP_LOG_MAX_FILES: ['logging.maxFiles', parseInt10],

  BROWSER_MCP_READ_ONLY: ['permissions.readOnly', parseBool],
  BROWSER_MCP_ALLOW_NAVIGATION: ['permissions.allowNavigation', parseBool],
  BROWSER_MCP_ALLOW_INTERACTION: ['permissions.allowInteraction', parseBool],
  BROWSER_MCP_ALLOW_FORM_SUBMISSION: ['permissions.allowFormSubmission', parseBool],
  BROWSER_MCP_ALLOW_SCREENSHOTS: ['permissions.allowScreenshots', parseBool],
  BROWSER_MCP_ALLOW_DOWNLOADS: ['permissions.allowDownloads', parseBool],
  BROWSER_MCP_ALLOW_UPLOADS: ['permissions.allowUploads', parseBool],
  BROWSER_MCP_ALLOW_JS_EXECUTION: ['permissions.allowJavaScriptExecution', parseBool],
  BROWSER_MCP_ALLOW_HTML_ACCESS: ['permissions.allowHtmlAccess', parseBool],
  BROWSER_MCP_ALLOW_AUTH_STATE: ['permissions.allowAuthStateManagement', parseBool],

  BROWSER_MCP_ALLOWED_DOMAINS: ['permissions.domains.allowedDomains', parseList],
  BROWSER_MCP_BLOCKED_DOMAINS: ['permissions.domains.blockedDomains', parseList],
  BROWSER_MCP_ALLOW_LOCALHOST: ['permissions.domains.allowLocalhost', parseBool],
  BROWSER_MCP_ALLOW_PRIVATE_NETWORK: ['permissions.domains.allowPrivateNetwork', parseBool],
  BROWSER_MCP_ALLOW_FILE_URLS: ['permissions.domains.allowFileUrls', parseBool],
  BROWSER_MCP_RESOLVE_DNS: ['permissions.domains.resolveDns', parseBool],

  BROWSER_MCP_CONFIRMATION_MODE: ['permissions.sensitiveActions.confirmation', parseEnum(ConfirmationModeSchema.options)],
  BROWSER_MCP_REQUIRE_CONFIRMATION: [
    'permissions.sensitiveActions.requireConfirmation',
    (name, raw) => {
      const list = parseList(name, raw);
      for (const item of list) {
        if (!(SENSITIVE_ACTIONS as readonly string[]).includes(item)) {
          throw new ConfigError(`Environment variable ${name}: unknown action "${item}". Valid: ${SENSITIVE_ACTIONS.join(', ')}`);
        }
      }
      return list;
    },
  ],
};

export function configFromEnv(env: NodeJS.ProcessEnv): Json {
  const out: Json = {};
  for (const [name, [dotted, parse]] of Object.entries(ENV_MAP)) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') continue;
    setPath(out, dotted, parse(name, raw));
  }
  return out;
}

const PATH_KEYS = ['screenshotDir', 'downloadDir', 'authStorageDir', 'userDataDir', 'logDir'] as const;

/** Make every relative path in a `paths` section absolute against `baseDir`. */
function resolvePathsSection(paths: unknown, baseDir: string): unknown {
  if (!isPlainObject(paths)) return paths;
  const out: Json = { ...paths };
  for (const key of PATH_KEYS) {
    if (typeof out[key] === 'string') out[key] = path.resolve(baseDir, out[key] as string);
  }
  if (Array.isArray(out.uploadDirs)) {
    out.uploadDirs = out.uploadDirs.map((p) => (typeof p === 'string' ? path.resolve(baseDir, p) : p));
  }
  return out;
}

function readConfigFile(file: string): Json {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError(`Cannot read config file ${file}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`Config file ${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) throw new ConfigError(`Config file ${file} must contain a JSON object`);
  delete parsed.$schema;
  delete parsed.$comment;
  if (parsed.paths) parsed.paths = resolvePathsSection(parsed.paths, path.dirname(file));
  return parsed;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  /** Explicit config file. Defaults to $BROWSER_MCP_CONFIG, then ./browser-mcp.config.json in the project root. */
  configPath?: string;
  /** Highest-precedence overrides (used by tests and embedders). */
  overrides?: ConfigInput;
  /** Base directory for relative paths coming from env/defaults/overrides. */
  baseDir?: string;
}

/**
 * Builds the effective configuration. Precedence (lowest → highest):
 * built-in defaults → config file → environment variables → `overrides`.
 */
export function loadConfig(opts: LoadConfigOptions = {}): Config & { configFile?: string } {
  const env = opts.env ?? process.env;
  const baseDir = opts.baseDir ?? PROJECT_ROOT;

  let configFile = opts.configPath ?? env.BROWSER_MCP_CONFIG;
  if (configFile) {
    configFile = path.resolve(baseDir, configFile);
    if (!existsSync(configFile)) throw new ConfigError(`Config file not found: ${configFile}`);
  } else {
    const fallback = path.join(baseDir, 'browser-mcp.config.json');
    if (existsSync(fallback)) configFile = fallback;
  }

  let merged: Json = configFile ? readConfigFile(configFile) : {};
  const envLayer = configFromEnv(env);
  if (envLayer.paths) envLayer.paths = resolvePathsSection(envLayer.paths, baseDir);
  merged = deepMerge(merged, envLayer);
  if (opts.overrides) {
    const o = { ...(opts.overrides as Json) };
    if (o.paths) o.paths = resolvePathsSection(o.paths, baseDir);
    merged = deepMerge(merged, o);
  }

  const result = ConfigSchema.safeParse(merged);
  if (!result.success) {
    throw new ConfigError(`Invalid configuration${configFile ? ` (file: ${configFile})` : ''}:\n${z.prettifyError(result.error)}`);
  }
  const config = result.data;
  // Defaults are relative; anchor them to the base directory.
  config.paths = resolvePathsSection(config.paths, baseDir) as Config['paths'];
  if (config.timeouts.defaultMs > config.timeouts.maxMs || config.timeouts.navigationMs > config.timeouts.maxMs) {
    throw new ConfigError('Invalid configuration: timeouts.defaultMs and timeouts.navigationMs must not exceed timeouts.maxMs');
  }
  return configFile ? { ...config, configFile } : config;
}

/** A redacted, human-readable view of the configuration (no secrets live in config, but keep it tidy). */
export function describeConfig(config: Config): Json {
  return {
    browser: {
      type: config.browser.type,
      headless: config.browser.headless,
      channel: config.browser.channel,
      viewport: config.browser.viewport,
      argCount: config.browser.args.length,
    },
    timeouts: config.timeouts,
    sessions: config.sessions,
    output: config.output,
    permissions: config.permissions,
    logging: { level: config.logging.level, file: config.logging.file },
  };
}
