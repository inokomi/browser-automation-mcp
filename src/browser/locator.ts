import type { Locator, Page } from 'playwright';
import { z } from 'zod';
import { BrowserMcpError } from '../utils/errors.js';

type AriaRole = Parameters<Page['getByRole']>[0];

const STRATEGIES = ['role', 'label', 'placeholder', 'text', 'testId', 'altText', 'title', 'selector'] as const;

/**
 * How to find an element. Prefer user-facing locators (role + name, label,
 * placeholder, text) — they survive markup changes. `selector` accepts CSS or any
 * Playwright selector and is the escape hatch.
 */
export const TargetSchema = z
  .object({
    role: z.string().min(1).optional().describe('ARIA role, e.g. "button", "link", "textbox", "checkbox", "heading"'),
    name: z.string().optional().describe('Accessible name to match together with role'),
    label: z.string().min(1).optional().describe('Text of the associated <label> or aria-label'),
    placeholder: z.string().min(1).optional().describe('Input placeholder text'),
    text: z.string().min(1).optional().describe('Visible text content'),
    testId: z.string().min(1).optional().describe('data-testid attribute value'),
    altText: z.string().min(1).optional().describe('Image alt text'),
    title: z.string().min(1).optional().describe('title attribute'),
    selector: z.string().min(1).optional().describe('CSS or Playwright selector (fallback when no user-facing locator fits)'),
    exact: z.boolean().optional().describe('Exact, case-sensitive match for name/label/placeholder/text (default: substring, case-insensitive)'),
    nth: z.number().int().min(-1).optional().describe('Pick the n-th match (0-based, -1 = last) when several elements match'),
    frame: z.string().min(1).optional().describe('CSS selector of an <iframe> to search inside'),
  })
  .strict()
  .refine((t) => STRATEGIES.filter((k) => t[k] !== undefined).length === 1, {
    message: `Specify exactly one of: ${STRATEGIES.join(', ')} ("name" is used together with "role")`,
  })
  .refine((t) => t.name === undefined || t.role !== undefined, { message: '"name" can only be used together with "role"' });

export type Target = z.infer<typeof TargetSchema>;

export function buildLocator(page: Page, target: Target): Locator {
  const root = target.frame ? page.frameLocator(target.frame) : page;
  const exact = target.exact;
  let loc: Locator;
  if (target.role !== undefined) {
    loc = root.getByRole(target.role as AriaRole, { ...(target.name !== undefined ? { name: target.name } : {}), ...(exact !== undefined ? { exact } : {}) });
  } else if (target.label !== undefined) loc = root.getByLabel(target.label, { exact });
  else if (target.placeholder !== undefined) loc = root.getByPlaceholder(target.placeholder, { exact });
  else if (target.text !== undefined) loc = root.getByText(target.text, { exact });
  else if (target.testId !== undefined) loc = root.getByTestId(target.testId);
  else if (target.altText !== undefined) loc = root.getByAltText(target.altText, { exact });
  else if (target.title !== undefined) loc = root.getByTitle(target.title, { exact });
  else if (target.selector !== undefined) loc = root.locator(target.selector);
  else throw new BrowserMcpError('INVALID_INPUT', 'No locator strategy given');

  if (target.nth !== undefined) loc = target.nth === -1 ? loc.last() : loc.nth(target.nth);
  return loc;
}

/** Human-readable description of a target, for results and logs. */
export function describeTarget(t: Target): string {
  const q = (s: string) => JSON.stringify(s);
  let d: string;
  if (t.role !== undefined) d = `role=${t.role}${t.name !== undefined ? `[name=${q(t.name)}]` : ''}`;
  else if (t.label !== undefined) d = `label=${q(t.label)}`;
  else if (t.placeholder !== undefined) d = `placeholder=${q(t.placeholder)}`;
  else if (t.text !== undefined) d = `text=${q(t.text)}`;
  else if (t.testId !== undefined) d = `testId=${q(t.testId)}`;
  else if (t.altText !== undefined) d = `altText=${q(t.altText)}`;
  else if (t.title !== undefined) d = `title=${q(t.title)}`;
  else d = `selector=${q(t.selector ?? '')}`;
  if (t.exact) d += ' (exact)';
  if (t.nth !== undefined) d += ` nth=${t.nth}`;
  if (t.frame) d = `frame(${t.frame}) >> ${d}`;
  return d;
}

/**
 * Resolve a target to exactly one element, failing fast with a useful message
 * instead of waiting for the full action timeout on a locator that can't match.
 */
export async function resolveSingle(page: Page, target: Target, timeoutMs: number): Promise<Locator> {
  const loc = buildLocator(page, target);
  try {
    await loc.first().waitFor({ state: 'attached', timeout: timeoutMs });
  } catch {
    throw new BrowserMcpError(
      'ELEMENT_NOT_FOUND',
      `No element matches ${describeTarget(target)}`,
      'Inspect the page with browser_get_interactive_elements or browser_snapshot to find a working locator.',
    );
  }
  if (target.nth === undefined) {
    const count = await loc.count();
    if (count > 1) {
      throw new BrowserMcpError(
        'INVALID_INPUT',
        `${count} elements match ${describeTarget(target)}`,
        'Make the locator more specific (e.g. role + name with exact: true) or pass "nth" to pick one.',
      );
    }
  }
  return loc;
}
