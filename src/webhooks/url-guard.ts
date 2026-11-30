import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { ApiError } from '../lib/errors.js';

// SSRF protection for webhook URLs.
//
// A webhook makes OUR server send a request to a URL the CUSTOMER chose. If we
// sent it anywhere, a customer could point it at things only our server can
// reach: the cloud metadata service at 169.254.169.254 (which hands out cloud
// credentials), our own Postgres/Redis, or other machines on our network.
//
// So every address a webhook would connect to is sorted into one of three groups:
//   forbidden: never allowed, not even in local development (link-local, which
//              includes 169.254.169.254, plus "this host", multicast, broadcast).
//   private:   loopback and private networks. Blocked unless
//              WEBHOOK_ALLOW_PRIVATE_URLS=true, which exists only so you can
//              receive webhooks on your own machine during development.
//   public:    everything else. Allowed.
//
// The check runs twice: when the endpoint is registered (fast feedback), and
// again at the moment of every delivery, on the exact address we connect to.
// The second check is what stops DNS rebinding: a hostname that resolved to a
// public address at registration and to 169.254.169.254 later.

type Verdict = 'public' | 'private' | 'forbidden';

const forbidden = new BlockList();
forbidden.addSubnet('0.0.0.0', 8, 'ipv4'); // "this network"; 0.0.0.0 reaches localhost on Linux
forbidden.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local: AWS/GCP/Azure metadata live here
forbidden.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata
forbidden.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
forbidden.addSubnet('240.0.0.0', 4, 'ipv4'); // reserved, including 255.255.255.255
forbidden.addAddress('::', 'ipv6'); // unspecified
forbidden.addSubnet('fe80::', 10, 'ipv6'); // link-local
forbidden.addSubnet('ff00::', 8, 'ipv6'); // multicast
forbidden.addAddress('fd00:ec2::254', 'ipv6'); // AWS metadata over IPv6

const privateRanges = new BlockList();
privateRanges.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
privateRanges.addSubnet('10.0.0.0', 8, 'ipv4');
privateRanges.addSubnet('172.16.0.0', 12, 'ipv4'); // includes Docker's default networks
privateRanges.addSubnet('192.168.0.0', 16, 'ipv4');
privateRanges.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
privateRanges.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF protocol assignments
privateRanges.addSubnet('192.0.2.0', 24, 'ipv4'); // documentation
privateRanges.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarking
privateRanges.addSubnet('198.51.100.0', 24, 'ipv4'); // documentation
privateRanges.addSubnet('203.0.113.0', 24, 'ipv4'); // documentation
privateRanges.addAddress('::1', 'ipv6'); // loopback
privateRanges.addSubnet('fc00::', 7, 'ipv6'); // unique local (IPv6 private networks)
privateRanges.addSubnet('2001:db8::', 32, 'ipv6'); // documentation
privateRanges.addSubnet('2002::', 16, 'ipv6'); // 6to4: embeds an IPv4 address
privateRanges.addSubnet('2001::', 32, 'ipv6'); // Teredo: embeds an IPv4 address

export function classifyIp(ip: string): Verdict {
  const family = isIP(ip);
  if (family === 0) return 'forbidden'; // not an IP at all: refuse rather than guess
  if (family === 6) {
    // An IPv6 address can carry an IPv4 address inside it, e.g.
    // ::ffff:169.254.169.254 (which a URL parser rewrites to ::ffff:a9fe:a9fe).
    // Judge it by the IPv4 address inside, or the wrapper would be a bypass.
    const inner = embeddedIpv4(ip);
    if (inner) return classifyIp(inner);
  }
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (forbidden.check(ip, type)) return 'forbidden';
  if (privateRanges.check(ip, type)) return 'private';
  return 'public';
}

// For ::ffff:a.b.c.d (IPv4-mapped), ::a.b.c.d (IPv4-compatible) and
// 64:ff9b::a.b.c.d (NAT64), returns a.b.c.d. Otherwise null.
function embeddedIpv4(ip: string): string | null {
  const groups = expandIpv6(ip);
  if (!groups) return null;
  const head = groups.slice(0, 6);
  const isMapped = head.slice(0, 5).every((g) => g === 0) && head[5] === 0xffff;
  const isCompatible = head.every((g) => g === 0) && (groups[6] !== 0 || groups[7] > 1); // not :: or ::1
  const isNat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (!isMapped && !isCompatible && !isNat64) return null;
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
}

// "::ffff:1.2.3.4" or "::ffff:102:304" -> eight 16-bit numbers.
function expandIpv6(ip: string): number[] | null {
  let text = ip.toLowerCase().split('%')[0]; // drop a zone id like %eth0
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted[1].split('.').map(Number);
    text = text.slice(0, -dotted[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [left, right] = text.split('::');
  const leftParts = left ? left.split(':') : [];
  const rightParts = right !== undefined && right !== '' ? right.split(':') : [];
  const missing = 8 - leftParts.length - rightParts.length;
  if (missing < 0 || (right === undefined && missing !== 0)) return null;
  const parts = [...leftParts, ...Array(missing).fill('0'), ...rightParts];
  const groups = parts.map((p) => parseInt(p, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

export type Resolver = (hostname: string) => Promise<LookupAddress[]>;

const systemResolver: Resolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export interface UrlGuardOptions {
  allowPrivate: boolean;
  // Swappable so tests can pretend a hostname resolves to any address.
  resolve?: Resolver;
}

export type UrlGuard = ReturnType<typeof createUrlGuard>;

export function createUrlGuard(opts: UrlGuardOptions) {
  const resolve = opts.resolve ?? systemResolver;

  function assertAllowed(ip: string, hostname: string) {
    const verdict = classifyIp(ip);
    if (verdict === 'forbidden' || (verdict === 'private' && !opts.allowPrivate)) {
      throw new ApiError(
        422,
        'webhook_url_forbidden',
        hostname.replace(/^\[|\]$/g, '') === ip
          ? `Webhook URLs must point to the public internet; ${ip} is not allowed`
          : `Webhook URLs must point to the public internet; ${hostname} resolves to ${ip}, which is not allowed`,
      );
    }
  }

  // Resolves a hostname and checks EVERY address it returns. If any one is
  // bad, the whole hostname is refused: a name that answers with one public
  // and one private address is exactly what a rebinding attack looks like.
  async function resolveSafe(hostname: string): Promise<LookupAddress[]> {
    const bare = hostname.replace(/^\[|\]$/g, ''); // URL keeps IPv6 in [brackets]
    if (isIP(bare)) {
      assertAllowed(bare, hostname);
      return [{ address: bare, family: isIP(bare) }];
    }
    let addresses: LookupAddress[];
    try {
      addresses = await resolve(bare);
    } catch {
      throw new ApiError(422, 'webhook_url_unresolvable', `Could not resolve the hostname ${hostname}`);
    }
    if (addresses.length === 0) {
      throw new ApiError(422, 'webhook_url_unresolvable', `Could not resolve the hostname ${hostname}`);
    }
    for (const a of addresses) assertAllowed(a.address, hostname);
    return addresses;
  }

  // Shape checks that don't need the network.
  function parse(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new ApiError(422, 'invalid_webhook_url', 'The webhook URL is not a valid URL');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ApiError(422, 'invalid_webhook_url', 'Webhook URLs must start with https:// or http://');
    }
    // user:password@host would put credentials in our logs and database.
    if (url.username || url.password) {
      throw new ApiError(422, 'invalid_webhook_url', 'Webhook URLs must not contain a username or password');
    }
    return url;
  }

  return {
    parse,
    resolveSafe,
    // Used when an endpoint is registered.
    async assertSafeUrl(raw: string): Promise<URL> {
      const url = parse(raw);
      await resolveSafe(url.hostname);
      return url;
    },
    // A replacement for Node's DNS lookup, passed to http.request(). Node calls
    // it to find the address to connect to, so the address we check here is
    // the address we connect to: no gap for DNS rebinding to slip through.
    // (Node skips lookup for IP-literal URLs; the sender checks those itself.)
    lookup(
      hostname: string,
      options: { all?: boolean },
      callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void,
    ) {
      resolveSafe(hostname).then(
        (addresses) => {
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, addresses[0].family);
        },
        (err: Error) => callback(err, ''),
      );
    },
  };
}
