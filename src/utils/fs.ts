import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { BrowserMcpError } from './errors.js';

export async function ensureDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
  } catch (err) {
    throw new BrowserMcpError('FILESYSTEM_ERROR', `Cannot create directory ${dir}: ${(err as Error).message}`, undefined, { cause: err });
  }
}

/** Restrict a user-supplied name to a safe single path segment. */
export function safeFileName(name: string, fallback = 'file'): string {
  const cleaned = name
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, '_')
    .slice(0, 120);
  return cleaned || fallback;
}

/** Profile names are used as file/directory names: keep them strict and predictable. */
export const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function assertProfileName(name: string): void {
  if (!PROFILE_NAME_PATTERN.test(name) || name.includes('..')) {
    throw new BrowserMcpError(
      'INVALID_INPUT',
      `Invalid profile name "${name}"`,
      'Use 1-64 characters: letters, digits, ".", "_" or "-", starting with a letter or digit.',
    );
  }
}

export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve `candidate` (following symlinks) and verify it lies inside one of `roots`.
 * Returns the real path. Throws if outside or missing.
 */
export async function resolveInside(candidate: string, roots: string[]): Promise<string> {
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (err) {
    throw new BrowserMcpError('FILESYSTEM_ERROR', `File not found: ${candidate}`, undefined, { cause: err });
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    if (isWithin(real, realRoot)) return real;
  }
  throw new BrowserMcpError(
    'PERMISSION_DENIED',
    `Path is outside the permitted upload directories: ${candidate}`,
    `Place the file in one of: ${roots.join(', ')}`,
  );
}

export function timestampForFile(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-');
}
