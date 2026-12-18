import path from 'node:path';
import { pino, type Logger, type StreamEntry, type Level } from 'pino';
import pinoRoll from 'pino-roll';
import type { Config } from '../config/index.js';
import { ensureDir } from '../utils/fs.js';

export type { Logger };

/**
 * Field paths whose values must never reach a log sink. Tool arguments are also
 * sanitized before logging (see sanitizeArgs), this is defense in depth.
 */
export const REDACT_PATHS = [
  'password',
  '*.password',
  'token',
  '*.token',
  'cookies',
  '*.cookies',
  '*.cookie',
  'authorization',
  '*.authorization',
  '*.headers.authorization',
  '*.headers.cookie',
  'storageState',
  '*.storageState',
  'args.value',
  'args.text',
  'args.values',
  'args.script',
  'args.files',
];

export interface LoggerHandle {
  logger: Logger;
  /** Flush and close file streams. */
  close(): Promise<void>;
}

/**
 * Creates the server logger. Output is JSON lines on stderr (stdout is reserved
 * for the MCP stdio protocol) plus optional size/time-rotated files.
 */
export async function createLogger(config: Config): Promise<LoggerHandle> {
  const level = config.logging.level;
  const streams: StreamEntry[] = [];
  const closers: Array<() => void> = [];

  if (config.logging.stderr) {
    streams.push({ level: level === 'silent' ? 'fatal' : (level as Level), stream: pino.destination({ fd: 2, sync: true }) });
  }
  if (config.logging.file && level !== 'silent') {
    await ensureDir(config.paths.logDir);
    const roll = await pinoRoll({
      file: path.join(config.paths.logDir, 'browser-mcp'),
      extension: '.log',
      frequency: config.logging.rotateFrequency,
      size: config.logging.maxFileSize,
      limit: { count: config.logging.maxFiles },
      mkdir: true,
    });
    streams.push({ level: level as Level, stream: roll });
    closers.push(() => roll.end());
  }

  const logger =
    streams.length === 0 || level === 'silent'
      ? pino({ level: 'silent' })
      : pino(
          {
            level,
            base: { service: 'browser-automation-mcp' },
            timestamp: pino.stdTimeFunctions.isoTime,
            redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
            formatters: { level: (label) => ({ level: label }) },
          },
          pino.multistream(streams),
        );

  return {
    logger,
    async close() {
      try {
        logger.flush();
      } catch {
        // flushing a closed stream is harmless at shutdown
      }
      for (const close of closers) close();
    },
  };
}

/** Keys whose values are user data or secrets and must be masked in logs/records. */
const SECRET_ARG_KEYS = new Set(['value', 'values', 'text', 'script', 'files', 'password', 'token', 'cookies', 'labels']);

/**
 * Produce a log-safe copy of tool arguments: secret-bearing fields are replaced with a
 * length marker, long strings are clipped. Locator descriptions and ids stay visible
 * because they are what make the log useful for debugging.
 */
export function sanitizeArgs(args: unknown, depth = 0): unknown {
  if (depth > 4) return '[…]';
  if (Array.isArray(args)) return args.slice(0, 20).map((v) => sanitizeArgs(v, depth + 1));
  if (args && typeof args === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (SECRET_ARG_KEYS.has(k)) {
        out[k] = Array.isArray(v) ? `[REDACTED x${v.length}]` : '[REDACTED]';
      } else {
        out[k] = sanitizeArgs(v, depth + 1);
      }
    }
    return out;
  }
  if (typeof args === 'string' && args.length > 300) return `${args.slice(0, 300)}…`;
  return args;
}
