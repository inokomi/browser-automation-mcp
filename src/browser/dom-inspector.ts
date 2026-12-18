import type { ElementHandle, Locator, Page } from 'playwright';

export interface InteractiveElement {
  index: number;
  tag: string;
  role: string;
  name: string;
  type?: string;
  href?: string;
  placeholder?: string;
  disabled?: boolean;
  checked?: boolean;
  /** Current value of non-secret fields (password values are never returned). */
  value?: string;
  /** Suggested target object to pass to interaction tools. */
  locator: Record<string, string | boolean>;
}

/**
 * Runs inside the page. Collects visible interactive elements with an approximate
 * accessible name and a suggested user-facing locator. Must be self-contained
 * (it is serialized into the browser).
 */
function collectInteractive(args: { root: Element | null; limit: number }): { elements: Omit<InteractiveElement, 'index'>[]; total: number } {
  const root = args.root ?? document.body;
  const selector = [
    'a[href]',
    'button',
    'input:not([type=hidden])',
    'select',
    'textarea',
    'summary',
    '[role=button]',
    '[role=link]',
    '[role=checkbox]',
    '[role=radio]',
    '[role=tab]',
    '[role=menuitem]',
    '[role=option]',
    '[role=switch]',
    '[role=combobox]',
    '[role=textbox]',
    '[role=searchbox]',
    '[contenteditable=""]',
    '[contenteditable=true]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const implicitRole = (el: Element): string => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(' ')[0]!;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') ?? '').toLowerCase();
    switch (tag) {
      case 'a':
        return 'link';
      case 'button':
      case 'summary':
        return 'button';
      case 'select':
        return el.hasAttribute('multiple') || Number(el.getAttribute('size') ?? 0) > 1 ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'input':
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        return 'textbox';
      default:
        return el.hasAttribute('contenteditable') ? 'textbox' : 'generic';
    }
  };

  const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

  const labelText = (el: Element): string => {
    const id = el.getAttribute('id');
    if (id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (lbl) return clean(lbl.textContent);
    }
    const wrap = el.closest('label');
    return wrap ? clean(wrap.textContent) : '';
  };

  const accessibleName = (el: Element): string => {
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => clean(document.getElementById(id)?.textContent))
        .join(' ')
        .trim();
      if (text) return text;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = (el.getAttribute('type') ?? '').toLowerCase();
      if (['button', 'submit', 'reset'].includes(type)) return clean((el as HTMLInputElement).value) || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
      if (type === 'image') return clean(el.getAttribute('alt'));
      const lbl = labelText(el);
      if (lbl) return lbl;
      return clean(el.getAttribute('title')) || clean(el.getAttribute('placeholder'));
    }
    const text = clean((el as HTMLElement).innerText ?? el.textContent);
    if (text) return text.slice(0, 100);
    const img = el.querySelector('img[alt]');
    if (img) return clean(img.getAttribute('alt'));
    return clean(el.getAttribute('title'));
  };

  const isVisible = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0;
  };

  const cssPath = (el: Element): string => {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `#${el.id}`;
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.body && parts.length < 5) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id)) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  };

  const all = Array.from(root.querySelectorAll(selector)).filter(isVisible);
  const elements: Omit<InteractiveElement, 'index'>[] = [];
  for (const el of all.slice(0, args.limit)) {
    const tag = el.tagName.toLowerCase();
    const role = implicitRole(el);
    const name = accessibleName(el).slice(0, 120);
    const type = el.getAttribute('type') ?? undefined;
    const placeholder = el.getAttribute('placeholder') ?? undefined;
    const testId = el.getAttribute('data-testid') ?? undefined;
    const lbl = ['input', 'select', 'textarea'].includes(tag) ? labelText(el) : '';

    let locator: Record<string, string | boolean>;
    if (role !== 'generic' && name) locator = { role, name, exact: true };
    else if (lbl) locator = { label: lbl, exact: true };
    else if (placeholder) locator = { placeholder, exact: true };
    else if (testId) locator = { testId };
    else locator = { selector: cssPath(el) };

    const item: Omit<InteractiveElement, 'index'> = { tag, role, name, locator };
    if (type) item.type = type;
    if (tag === 'a') item.href = (el as HTMLAnchorElement).href;
    if (placeholder) item.placeholder = placeholder;
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    if (type === 'checkbox' || type === 'radio') item.checked = (el as HTMLInputElement).checked;
    else if (el.getAttribute('aria-checked')) item.checked = el.getAttribute('aria-checked') === 'true';
    if ((tag === 'input' || tag === 'textarea' || tag === 'select') && type !== 'password' && !['checkbox', 'radio', 'submit', 'button', 'file'].includes(type ?? '')) {
      const v = (el as HTMLInputElement).value;
      if (v) item.value = v.slice(0, 200);
    }
    elements.push(item);
  }
  return { elements, total: all.length };
}

export async function getInteractiveElements(page: Page, scope: Locator | undefined, limit: number) {
  const root = scope ? await scope.elementHandle() : null;
  try {
    // Playwright unboxes the ElementHandle into the live Element inside the page.
    const res = await page.evaluate(collectInteractive, { root: root as ElementHandle<Element> | null, limit });
    return { elements: res.elements.map((e, i) => ({ index: i, ...e })) as InteractiveElement[], total: res.total };
  } finally {
    await root?.dispose();
  }
}

export interface ElementDetails {
  tag: string;
  attributes: Record<string, string>;
  text: string;
  visible: boolean;
  enabled: boolean;
  editable: boolean;
  checked?: boolean;
  boundingBox: { x: number; y: number; width: number; height: number } | null;
}

/** Attributes and state of one element. Password values are never returned. */
export async function getElementDetails(locator: Locator, maxText: number): Promise<ElementDetails> {
  const [base, visible, enabled, editable, boundingBox] = await Promise.all([
    locator.evaluate((el, max) => {
      const attributes: Record<string, string> = {};
      const isPassword = el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'password';
      for (const a of Array.from(el.attributes)) attributes[a.name] = isPassword && a.name === 'value' ? '[redacted]' : a.value.slice(0, 500);
      if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') && !isPassword) {
        attributes['(current value)'] = String((el as HTMLInputElement).value ?? '').slice(0, 500);
      }
      const checkable = el.tagName === 'INPUT' && ['checkbox', 'radio'].includes((el as HTMLInputElement).type);
      return {
        tag: el.tagName.toLowerCase(),
        attributes,
        text: ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, max),
        ...(checkable ? { checked: (el as HTMLInputElement).checked } : {}),
      };
    }, maxText),
    locator.isVisible(),
    locator.isEnabled().catch(() => false),
    locator.isEditable().catch(() => false),
    locator.boundingBox(),
  ]);
  return { ...base, visible, enabled, editable, boundingBox };
}

/**
 * Whether clicking/pressing Enter on this element would submit a form:
 * submit buttons, image inputs, and Enter inside a form text field.
 */
export async function wouldSubmitForm(locator: Locator, action: 'click' | 'enter'): Promise<boolean> {
  return locator
    .evaluate((el, act) => {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') ?? '').toLowerCase();
      const form = (el as HTMLInputElement).form ?? el.closest('form');
      if (!form) return false;
      if (act === 'click') {
        if (tag === 'button') return type === '' || type === 'submit';
        if (tag === 'input') return type === 'submit' || type === 'image';
        return false;
      }
      // Implicit submission: Enter in a single-line text field of a form.
      return tag === 'input' && !['checkbox', 'radio', 'button', 'reset', 'file', 'range', 'color'].includes(type);
    }, action)
    .catch(() => false);
}
