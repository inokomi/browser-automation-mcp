import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { DomainPolicy } from '../config/permissions.js';

export type UrlVerdict = { allowed: true; url: URL } | { allowed: false; reason: string; url?: URL };

export type Resolver = (hostname: string) => Promise<string[]>;

const defaultResolver: Resolver = async (hostname) => (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addSubnet('0.0.0.0', 8, 'ipv4'); // "this host"; 0.0.0.0 reaches local services on many OSes
loopback.addAddress('::1', 'ipv6');
loopback.addAddress('::', 'ipv6');

const privateNet = new BlockList();
for (const [net, prefix] of [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16], // link-local, includes cloud metadata endpoints (169.254.169.254)
  ['100.64.0.0', 10], // carrier-grade NAT
  ['192.0.0.0', 24],
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
] as const) {
  privateNet.addSubnet(net, prefix, 'ipv4');
}
privateNet.addSubnet('fc00::', 7, 'ipv6'); // unique local
privateNet.addSubnet('fe80::', 10, 'ipv6'); // link-local
privateNet.addSubnet('ff00::', 8, 'ipv6'); // multicast

export type AddressClass = 'loopback' | 'private' | 'public';

/** Classify an IP literal. IPv4-mapped IPv6 (::ffff:a.b.c.d) is classified by its IPv4 part. */
export function classifyIp(address: string): AddressClass {
  let ip = address.replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  const family = isIP(ip);
  if (family === 0) return 'public';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (loopback.check(ip, type)) return 'loopback';
  if (privateNet.check(ip, type)) return 'private';
  return 'public';
}

/**
 * Pattern semantics:
 * - `example.com`   matches example.com and every subdomain
 * - `*.example.com` matches subdomains only
 */
export function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const p = pattern.trim().toLowerCase().replace(/\.$/, '');
  if (!p) return false;
  if (p.startsWith('*.')) {
    const base = p.slice(2);
    return h.endsWith(`.${base}`);
  }
  return h === p || h.endsWith(`.${p}`);
}

function isLocalhostName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost');
}

function isPrivateName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa');
}

/**
 * Validates URLs against the configured domain policy. Used both before
 * top-level navigation and, via request routing, for every request a page makes.
 */
export class DomainValidator {
  private readonly dnsCache = new Map<string, { at: number; addresses: string[] }>();
  private static readonly DNS_TTL_MS = 60_000;

  constructor(
    private readonly policy: DomainPolicy,
    private readonly resolver: Resolver = defaultResolver,
  ) {}

  /** Whether any destination can be refused (false only for a fully open policy). */
  get restrictsDestinations(): boolean {
    const p = this.policy;
    return p.allowedDomains.length > 0 || p.blockedDomains.length > 0 || !p.allowLocalhost || !p.allowPrivateNetwork;
  }

  /** Full check for a top-level navigation: scheme, block list, allow list, local/private targets. */
  async checkNavigation(rawUrl: string): Promise<UrlVerdict> {
    const parsed = this.parse(rawUrl);
    if (!parsed.allowed) return parsed;
    const url = parsed.url;
    if (url.href === 'about:blank') return { allowed: true, url };
    const scheme = this.checkScheme(url);
    if (scheme) return { allowed: false, reason: scheme, url };
    if (url.protocol === 'file:') return { allowed: true, url };

    const host = url.hostname;
    const hard = await this.checkHost(host);
    if (hard) return { allowed: false, reason: hard, url };

    const { allowedDomains } = this.policy;
    if (allowedDomains.length > 0 && !allowedDomains.some((p) => hostMatches(host.replace(/^\[|\]$/g, ''), p))) {
      return { allowed: false, reason: `Host "${host}" is not in the allowed domain list`, url };
    }
    return { allowed: true, url };
  }

  /**
   * Check for any request issued by a page (sub-resources, XHR, iframes). The allow
   * list is not applied (pages legitimately load CDN assets) but the block list,
   * scheme rules and local/private network protection are.
   */
  async checkRequest(rawUrl: string): Promise<UrlVerdict> {
    const parsed = this.parse(rawUrl);
    if (!parsed.allowed) return parsed;
    const url = parsed.url;
    if (url.protocol === 'data:' || url.protocol === 'blob:' || url.protocol === 'about:') return { allowed: true, url };
    const scheme = this.checkScheme(url, ['ws:', 'wss:']);
    if (scheme) return { allowed: false, reason: scheme, url };
    if (url.protocol === 'file:') return { allowed: true, url };
    const hard = await this.checkHost(url.hostname);
    return hard ? { allowed: false, reason: hard, url } : { allowed: true, url };
  }

  private parse(rawUrl: string): UrlVerdict {
    try {
      return { allowed: true, url: new URL(rawUrl) };
    } catch {
      return { allowed: false, reason: `Invalid URL: ${rawUrl}` };
    }
  }

  private checkScheme(url: URL, extra: string[] = []): string | undefined {
    const ok = ['http:', 'https:', ...extra];
    if (url.protocol === 'file:') {
      return this.policy.allowFileUrls ? undefined : 'file:// URLs are disabled (permissions.domains.allowFileUrls)';
    }
    if (!ok.includes(url.protocol)) return `URL scheme "${url.protocol}" is not permitted`;
    if (url.username || url.password) return 'URLs with embedded credentials are not permitted';
    return undefined;
  }

  /** Block list + loopback/private checks shared by navigation and request checks. */
  private async checkHost(rawHost: string): Promise<string | undefined> {
    const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return 'URL has no host';
    const blocked = this.policy.blockedDomains.find((p) => hostMatches(host, p));
    if (blocked) return `Host "${host}" is blocked by pattern "${blocked}"`;

    const ipClass = isIP(host) ? classifyIp(host) : undefined;
    if (isLocalhostName(host) || ipClass === 'loopback') {
      return this.policy.allowLocalhost ? undefined : `Access to localhost/loopback ("${host}") is disabled (permissions.domains.allowLocalhost)`;
    }
    if (ipClass === 'private' || (!ipClass && isPrivateName(host))) {
      return this.policy.allowPrivateNetwork
        ? undefined
        : `Access to private network address "${host}" is disabled (permissions.domains.allowPrivateNetwork)`;
    }
    if (ipClass || !this.policy.resolveDns) return undefined;
    if (this.policy.allowLocalhost && this.policy.allowPrivateNetwork) return undefined;

    const addresses = await this.resolve(host);
    for (const addr of addresses) {
      const cls = classifyIp(addr);
      if (cls === 'loopback' && !this.policy.allowLocalhost) {
        return `Host "${host}" resolves to loopback address ${addr}; localhost access is disabled`;
      }
      if (cls === 'private' && !this.policy.allowPrivateNetwork) {
        return `Host "${host}" resolves to private address ${addr}; private network access is disabled`;
      }
    }
    return undefined;
  }

  private async resolve(host: string): Promise<string[]> {
    const cached = this.dnsCache.get(host);
    if (cached && Date.now() - cached.at < DomainValidator.DNS_TTL_MS) return cached.addresses;
    let addresses: string[] = [];
    try {
      addresses = await this.resolver(host);
    } catch {
      // Unresolvable names fail in the browser anyway; nothing to protect against here.
      addresses = [];
    }
    this.dnsCache.set(host, { at: Date.now(), addresses });
    if (this.dnsCache.size > 2_000) this.dnsCache.delete(this.dnsCache.keys().next().value!);
    return addresses;
  }
}
