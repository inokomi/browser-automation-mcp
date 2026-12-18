import { describe, expect, it } from 'vitest';
import { PermissionsSchema, DomainPolicySchema } from '../../src/config/permissions.js';
import { classifyIp, DomainValidator, hostMatches } from '../../src/security/domain-validator.js';
import { PermissionManager } from '../../src/security/permission-manager.js';
import { sanitizeArgs } from '../../src/logging/logger.js';
import { redactUrl } from '../../src/browser/session-manager.js';
import { ExecutionLog } from '../../src/logging/execution-log.js';

const policy = (p: Record<string, unknown> = {}) => DomainPolicySchema.parse(p);
const noDns = async () => [] as string[];

describe('classifyIp', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.8.9.10', 'loopback'],
    ['0.0.0.0', 'loopback'],
    ['::1', 'loopback'],
    ['[::1]', 'loopback'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['10.1.2.3', 'private'],
    ['172.20.0.1', 'private'],
    ['192.168.1.1', 'private'],
    ['169.254.169.254', 'private'],
    ['100.64.0.1', 'private'],
    ['fd00::1', 'private'],
    ['fe80::1', 'private'],
    ['::ffff:10.0.0.1', 'private'],
    ['8.8.8.8', 'public'],
    ['172.32.0.1', 'public'],
    ['2606:4700::1111', 'public'],
  ])('%s → %s', (ip, cls) => expect(classifyIp(ip)).toBe(cls));
});

describe('hostMatches', () => {
  it('matches domain and subdomains for plain patterns', () => {
    expect(hostMatches('example.com', 'example.com')).toBe(true);
    expect(hostMatches('www.example.com', 'example.com')).toBe(true);
    expect(hostMatches('badexample.com', 'example.com')).toBe(false);
  });
  it('matches only subdomains for wildcard patterns', () => {
    expect(hostMatches('a.example.com', '*.example.com')).toBe(true);
    expect(hostMatches('example.com', '*.example.com')).toBe(false);
  });
  it('is case-insensitive and ignores trailing dots', () => {
    expect(hostMatches('WWW.Example.COM.', 'example.com')).toBe(true);
  });
});

describe('DomainValidator', () => {
  it('allows ordinary public https URLs by default', async () => {
    const v = new DomainValidator(policy(), noDns);
    expect((await v.checkNavigation('https://example.com/path')).allowed).toBe(true);
    expect((await v.checkNavigation('about:blank')).allowed).toBe(true);
  });

  it.each([
    ['http://localhost:3000/', /localhost/],
    ['http://app.localhost/', /localhost/],
    ['http://127.0.0.1/', /loopback/],
    ['http://2130706433/', /loopback/], // decimal form of 127.0.0.1
    ['http://0x7f.1/', /loopback/],
    ['http://[::1]:8080/', /loopback/],
    ['http://192.168.0.10/', /private/],
    ['http://169.254.169.254/latest/meta-data', /private/],
    ['http://printer.local/', /private/],
    ['file:///etc/passwd', /file:\/\//],
    ['javascript:alert(1)', /scheme/],
    ['data:text/html,hi', /scheme/],
    ['chrome://settings', /scheme/],
    ['https://user:pass@example.com/', /credentials/],
    ['not a url', /Invalid URL/],
  ])('blocks %s', async (url, reason) => {
    const verdict = await new DomainValidator(policy(), noDns).checkNavigation(url);
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toMatch(reason);
  });

  it('blocks public names that resolve to private addresses (DNS check)', async () => {
    const v = new DomainValidator(policy(), async (h) => (h === 'sneaky.example' ? ['10.0.0.5'] : ['93.184.216.34']));
    expect((await v.checkNavigation('https://sneaky.example/')).allowed).toBe(false);
    expect((await v.checkNavigation('https://fine.example/')).allowed).toBe(true);
  });

  it('honors allowLocalhost / allowPrivateNetwork / allowFileUrls', async () => {
    const v = new DomainValidator(policy({ allowLocalhost: true, allowPrivateNetwork: true, allowFileUrls: true }), noDns);
    expect((await v.checkNavigation('http://localhost:3000')).allowed).toBe(true);
    expect((await v.checkNavigation('http://10.0.0.1')).allowed).toBe(true);
    expect((await v.checkNavigation('file:///tmp/x.html')).allowed).toBe(true);
  });

  it('applies the allow list to navigation but not to sub-resources', async () => {
    const v = new DomainValidator(policy({ allowedDomains: ['example.com'] }), noDns);
    expect((await v.checkNavigation('https://docs.example.com/')).allowed).toBe(true);
    expect((await v.checkNavigation('https://other.org/')).allowed).toBe(false);
    expect((await v.checkRequest('https://cdn.other.org/lib.js')).allowed).toBe(true);
  });

  it('applies the block list everywhere, overriding the allow list', async () => {
    const v = new DomainValidator(policy({ allowedDomains: ['example.com'], blockedDomains: ['ads.example.com', 'tracker.net'] }), noDns);
    expect((await v.checkNavigation('https://ads.example.com/')).allowed).toBe(false);
    expect((await v.checkRequest('https://tracker.net/pixel.gif')).allowed).toBe(false);
    expect((await v.checkRequest('http://127.0.0.1/admin')).allowed).toBe(false);
  });
});

describe('PermissionManager', () => {
  const pm = (p: Record<string, unknown> = {}) => new PermissionManager(PermissionsSchema.parse(p), noDns);

  it('grants safe defaults and denies risky capabilities by default', () => {
    const m = pm();
    for (const c of ['navigate', 'interact', 'input', 'submit', 'screenshot', 'html'] as const) expect(m.isAllowed(c)).toBe(true);
    for (const c of ['download', 'upload', 'evaluate'] as const) expect(m.isAllowed(c)).toBe(false);
    expect(() => m.assert('evaluate')).toThrow(/JavaScript execution is disabled|not permitted/);
  });

  it('read-only mode blocks every mutating capability even if individually enabled', () => {
    const m = pm({ readOnly: true, allowUploads: true, allowJavaScriptExecution: true, allowDownloads: true });
    for (const c of ['interact', 'input', 'submit', 'upload', 'evaluate', 'download', 'auth_state_write'] as const) expect(m.isAllowed(c)).toBe(false);
    for (const c of ['navigate', 'screenshot', 'html', 'auth_state_read'] as const) expect(m.isAllowed(c)).toBe(true);
    expect(() => m.assert('interact')).toThrow(/read-only mode/);
    expect(m.blockNonGetRequests).toBe(true);
  });

  it('form submission depends on interaction and submission switches', () => {
    expect(pm({ allowFormSubmission: false }).isAllowed('submit')).toBe(false);
    expect(pm({ allowFormSubmission: false }).blockFormPosts).toBe(true);
    expect(pm({ allowInteraction: false }).isAllowed('submit')).toBe(false);
  });

  it('validates navigation URLs', async () => {
    await expect(pm().assertNavigationUrl('http://localhost')).rejects.toThrow(/blocked/);
    await expect(pm({ allowNavigation: false }).assertNavigationUrl('https://example.com')).rejects.toThrow(/not permitted/);
    await expect(pm().assertNavigationUrl('example.com')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(pm().assertNavigationUrl('https://example.com')).resolves.toBeInstanceOf(URL);
  });
});

describe('log hygiene', () => {
  it('sanitizeArgs masks secrets but keeps locators', () => {
    const out = sanitizeArgs({ target: { label: 'Password' }, value: 'hunter2', text: 'abc', files: ['a', 'b'], sessionId: 's_1' }) as any;
    expect(out).toEqual({ target: { label: 'Password' }, value: '[REDACTED]', text: '[REDACTED]', files: '[REDACTED x2]', sessionId: 's_1' });
    expect(JSON.stringify(out)).not.toContain('hunter2');
  });

  it('redactUrl strips query strings, fragments and credentials', () => {
    expect(redactUrl('https://u:p@example.com/cb?code=SECRET#token=X')).toBe('https://example.com/cb?[redacted]');
  });

  it('ExecutionLog is bounded and filterable', () => {
    const log = new ExecutionLog(3);
    for (let i = 0; i < 5; i++) log.add({ kind: 'tool', status: i % 2 ? 'error' : 'success', tool: `t${i}` });
    expect(log.query().map((r) => r.tool)).toEqual(['t2', 't3', 't4']);
    expect(log.query({ status: 'error' }).map((r) => r.tool)).toEqual(['t3']);
    expect(log.stats().total).toBe(5);
  });
});
