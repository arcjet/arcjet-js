function parseXForwardedFor(value?: string | null): string[] {
  if (typeof value !== "string") {
    return [];
  }

  const forwardedIps = [];

  // As per MDN X-Forwarded-For Headers documentation at
  // https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Forwarded-For
  // The `x-forwarded-for` header may return one or more IP addresses as
  // "client IP, proxy 1 IP, proxy 2 IP", so we want to split by the comma and
  // trim each item.
  for (const item of value.split(",")) {
    forwardedIps.push(item.trim());
  }

  return forwardedIps;
}

type Ipv4Tuple = [number, number, number, number];
type Ipv6Tuple = [number, number, number, number, number, number, number, number];

function isIpv4Cidr(cidr: unknown): cidr is Ipv4Cidr {
  return (
    typeof cidr === "object" &&
    cidr !== null &&
    "type" in cidr &&
    typeof cidr.type === "string" &&
    cidr.type === "v4" &&
    "contains" in cidr &&
    typeof cidr.contains === "function"
  );
}

function isIpv6Cidr(cidr: unknown): cidr is Ipv6Cidr {
  return (
    typeof cidr === "object" &&
    cidr !== null &&
    "type" in cidr &&
    typeof cidr.type === "string" &&
    cidr.type === "v6" &&
    "contains" in cidr &&
    typeof cidr.contains === "function"
  );
}

function isProxyService(value: unknown): value is ProxyService {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "service";
}

// Resolve a candidate IP found in a (trusted) header or platform field.
//
// Returns `undefined` when the candidate is not a usable global IP, so callers
// can continue to the next candidate exactly as before. When services are
// configured and the candidate is the edge address of one of them, the real
// client IP is read from that service's declared header(s) instead.
//
// The service header carries the same trust level as the candidate it is read
// from. For platform- or socket-attested candidates (`request.ip`,
// `socket.remoteAddress`, the platform-specific header branches) that means the
// service header cannot be spoofed by a client connecting directly. For
// candidates pulled from a generic header walk (e.g. the `x-forwarded-for`
// fallback when no `platform` is set) it carries no more trust than the
// surrounding header walk already does — a direct client can forge both.
function resolveCandidate(
  value: unknown,
  services: ReadonlyArray<ProxyService>,
  proxies: ReadonlyArray<string | Cidr>,
  headers: HeaderLike["headers"],
): string | undefined {
  const candidate = normalizeIp(value);
  if (!isGlobalIp(candidate, proxies)) {
    return undefined;
  }

  if (services.length === 0) {
    return candidate;
  }

  // The candidate already passed `isGlobalIp` above, so it is a routable IP.
  // It is therefore the edge address of a service exactly when it falls inside
  // that service's ranges, i.e. when treating those ranges as proxies makes it
  // no longer "global". This reuses the same matching as trusted proxies.
  const service = services.find((service) => !isGlobalIp(candidate, service.ranges));
  if (!service) {
    return candidate;
  }

  // The candidate is a known service edge but we can't read its headers, so we
  // can't recover the real client IP. Skip it rather than returning the proxy.
  if (typeof headers !== "object" || headers === null) {
    return undefined;
  }

  for (const { header, format } of service.clientIp) {
    const value = getHeader(headers, header);
    // `parseXForwardedFor` trims each item; mirror that for the single-IP
    // format so a header value padded with whitespace still parses.
    const items =
      format === "ip"
        ? [typeof value === "string" ? value.trim() : value]
        : // oxlint-disable-next-line unicorn/no-array-reverse
          parseXForwardedFor(value).reverse();
    for (const rawItem of items) {
      const item = normalizeIp(rawItem);
      // The client IP from a service header is the real client, so we don't
      // resolve services again (avoiding loops); only filter trusted proxies.
      if (isGlobalIp(item, proxies)) {
        return item;
      }
    }
  }

  // The candidate is a known service edge but none of its headers held a usable
  // client IP. Skip it rather than returning the proxy address.
  return undefined;
}

function isTrustedProxy(
  segments: ReadonlyArray<number>,
  proxies?: ReadonlyArray<string | Cidr> | null,
) {
  if (Array.isArray(proxies) && proxies.length > 0) {
    return proxies.some((proxy) => {
      if (typeof proxy === "string") {
        const address = parseIp(normalizeIp(proxy));
        return (
          address?.length === segments.length &&
          address.every((segment, index) => segment === segments[index])
        );
      }
      if (isIpv4Tuple(segments) && isIpv4Cidr(proxy)) {
        return proxy.contains(segments);
      }
      if (isIpv6Tuple(segments) && isIpv6Cidr(proxy)) {
        return proxy.contains(segments);
      }
      return false;
    });
  }

  return false;
}

// Based on CIDR matching implementation in `ipaddr.js`
// Source code:
// https://github.com/whitequark/ipaddr.js/blob/08c2cd41e2cb3400683cbd503f60421bfdf66921/lib/ipaddr.js#L107-L130
//
// Licensed: The MIT License (MIT)
// Copyright (C) 2011-2017 whitequark <whitequark@whitequark.org>
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
function cidrContains(cidr: Cidr, ip: number[]): boolean {
  let part = 0;
  let shift;
  let cidrBits = cidr.bits;

  while (cidrBits > 0) {
    shift = cidr.partSize - cidrBits;
    if (shift < 0) {
      shift = 0;
    }

    if (ip[part] >> shift !== cidr.parts[part] >> shift) {
      return false;
    }

    cidrBits -= cidr.partSize;
    part += 1;
  }

  return true;
}

class Ipv4Cidr {
  type = "v4" as const;
  partSize = 8 as const;
  parts: Readonly<Ipv4Tuple>;
  bits: number;

  constructor(parts: Ipv4Tuple, bits: number) {
    this.bits = bits;
    this.parts = parts;
    Object.freeze(this);
  }

  contains(ip: Array<number>): boolean {
    return cidrContains(this, ip);
  }
}

class Ipv6Cidr {
  type = "v6" as const;
  partSize = 16 as const;
  parts: Readonly<Ipv6Tuple>;
  bits: number;

  constructor(parts: Ipv6Tuple, bits: number) {
    this.bits = bits;
    this.parts = parts;
    Object.freeze(this);
  }

  contains(ip: Array<number>): boolean {
    return cidrContains(this, ip);
  }
}

function parseCidr(cidr: `${string}/${string}`): Cidr {
  // Pre-condition: `cidr` has be verified to have at least one `/`

  const cidrParts = cidr.split("/");
  if (cidrParts.length !== 2) {
    throw new Error("invalid CIDR address: must be exactly 2 parts");
  }
  if (!/^\d+$/.test(cidrParts[1])) {
    throw new Error("invalid CIDR address: incorrect amount of bits");
  }

  const parser = new Parser(cidrParts[0]);
  const maybeIpv4 = parser.readIpv4Address();
  if (
    isIpv4Tuple(maybeIpv4) &&
    parser.state.length === 0 &&
    maybeIpv4.every((part) => part >= 0 && part <= 255)
  ) {
    const bits = parseInt(cidrParts[1], 10);
    if (isNaN(bits) || bits < 0 || bits > 32) {
      throw new Error("invalid CIDR address: incorrect amount of bits");
    }

    return new Ipv4Cidr(maybeIpv4, bits);
  }

  const maybeIpv6 = parser.readIpv6Address();
  if (isIpv6Tuple(maybeIpv6) && parser.state.length === 0) {
    const bits = parseInt(cidrParts[1], 10);
    if (isNaN(bits) || bits < 0 || bits > 128) {
      throw new Error("invalid CIDR address: incorrect amount of bits");
    }

    // Candidates are unmapped before matching, so a range inside
    // `::ffff:0:0/96` has to become the IPv4 range it stands for.
    const octets = mappedIpv4Octets(maybeIpv6);
    if (octets && bits >= 96) {
      return new Ipv4Cidr(octets, bits - 96);
    }

    return new Ipv6Cidr(maybeIpv6, bits);
  }

  throw new Error("invalid CIDR address: could not parse IP address");
}

function isCidr(address: string): address is `${string}/${string}` {
  return address.includes("/");
}

/**
 * Parse CIDR addresses and keep non-CIDR IP addresses.
 *
 * @param value
 *   Value to parse.
 * @returns
 *   Parsed {@linkcode Cidr} if range or given `value` if IP.
 */
export function parseProxy(value: string): string | Cidr {
  const candidate = value.trim();
  if (candidate === "") {
    throw new Error("invalid proxy address: expected an IP address or CIDR range");
  }
  if (isCidr(candidate)) {
    return parseCidr(candidate);
  }
  if (!isValidIp(candidate)) {
    throw new Error(`invalid proxy address: ${JSON.stringify(value)}`);
  }
  return candidate;
}

/**
 * Parse a list of trusted proxies.
 *
 * CIDR range strings are parsed to {@linkcode Cidr} (so they match by range);
 * plain IP strings are passed through unchanged. {@linkcode ProxyService}
 * objects (such as those created by {@linkcode cloudflare}) are shallow-cloned
 * with parsed ranges. Use this to normalize the `proxies` option before handing
 * it to {@linkcode findIp}.
 *
 * @param proxies
 *   Trusted proxies to parse.
 * @returns
 *   Parsed proxies.
 */
export function parseProxies(
  proxies: ReadonlyArray<string | ProxyService>,
): Array<string | Cidr | ProxyService> {
  return proxies.map((proxy) => {
    if (typeof proxy === "string") {
      return parseProxy(proxy);
    }
    return {
      ...proxy,
      // Parse service ranges once here so validation, trust-all detection, and
      // request-time matching reuse the same immutable CIDR objects.
      ranges: proxy.ranges.map((range) => (typeof range === "string" ? parseProxy(range) : range)),
    };
  });
}

/** Check whether proxy configuration trusts an entire IP address family. */
export function hasTrustAllProxy(proxies: ReadonlyArray<string | Cidr | ProxyService>): boolean {
  for (const proxy of proxies) {
    if (isIpv4Cidr(proxy) || isIpv6Cidr(proxy)) {
      if (proxy.bits === 0) return true;
      continue;
    }
    if (isProxyService(proxy)) {
      if (
        proxy.ranges.some((range) => {
          const parsed = typeof range === "string" ? parseProxy(range) : range;
          return (isIpv4Cidr(parsed) || isIpv6Cidr(parsed)) && parsed.bits === 0;
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Check whether a value is a syntactically valid IPv4 or IPv6 address.
 */
function parseIp(value: unknown): Ipv4Tuple | Ipv6Tuple | undefined {
  if (typeof value !== "string" || value === "") {
    return undefined;
  }
  const ipv4 = new Parser(value);
  const octets = ipv4.readIpv4Address();
  if (
    isIpv4Tuple(octets) &&
    ipv4.state.length === 0 &&
    octets.every((part) => part >= 0 && part <= 255)
  ) {
    return octets;
  }
  const ipv6 = new Parser(value);
  const segments = ipv6.readIpv6Address();
  return isIpv6Tuple(segments) && ipv6.state.length === 0 ? segments : undefined;
}

/** Get the IPv4 octets of an IPv4-mapped IPv6 address (`::ffff:0:0/96`). */
function mappedIpv4Octets(segments: Ipv6Tuple): Ipv4Tuple | undefined {
  if (segments.slice(0, 5).every((segment) => segment === 0) && segments[5] === 0xffff) {
    return [segments[6] >> 8, segments[6] & 0xff, segments[7] >> 8, segments[7] & 0xff];
  }
}

/**
 * Get the bare address from a detected value.
 *
 * Drops a port and brackets (`1.1.1.1:443`, `[2606:4700::1]:443`), which some
 * proxies add, and turns an IPv4-mapped IPv6 address into the IPv4 address it
 * stands for: Node.js reports IPv4 peers as `::ffff:a.b.c.d` when a server
 * listens on `::`. Other values are returned unchanged.
 */
function normalizeIp(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const match = /^(?:\[([^\]]+)\]|(\d+\.\d+\.\d+\.\d+))(?::\d+)?$/.exec(value);
  const address = match?.[1] ?? match?.[2] ?? value;
  const ip = parseIp(address);
  const octets = isIpv6Tuple(ip) ? mappedIpv4Octets(ip) : undefined;
  return octets ? octets.join(".") : address;
}

export function isValidIp(value: unknown): value is string {
  return typeof parseIp(value) !== "undefined";
}

function isIpv4Tuple(segements?: ArrayLike<number>): segements is Ipv4Tuple {
  if (typeof segements === "undefined") {
    return false;
  }

  return segements.length === 4;
}

function isIpv6Tuple(segements?: ArrayLike<number>): segements is Ipv6Tuple {
  if (typeof segements === "undefined") {
    return false;
  }

  return segements.length === 8;
}

function u16FromBytes([high, low]: [number, number]) {
  // IPv6 groups are big-endian, whatever the platform's byte order is.
  return (high << 8) | low;
}

function u32FromBytes(bytes: Ipv4Tuple) {
  const u8 = new Uint8Array(bytes);
  return new Uint32Array(u8.buffer)[0];
}

// This Parser and "is global" comparisons are a TypeScript implementation of
// similar code in the Rust stdlib with only slight deviations as noted.
//
// We want to mirror Rust's logic as close as possible, because we'll be relying
// on its implementation when we add a Wasm library to determine IPs and only
// falling back to JavaScript in non-Wasm environments.
//
// Parser source:
// https://github.com/rust-lang/rust/blob/07921b50ba6dcb5b2984a1dba039a38d85bffba2/library/core/src/net/parser.rs#L34
// Comparison source:
// https://github.com/rust-lang/rust/blob/87e1447aadaa2899ff6ccabe1fa669eb50fb60a1/library/core/src/net/ip_addr.rs#L749
// https://github.com/rust-lang/rust/blob/87e1447aadaa2899ff6ccabe1fa669eb50fb60a1/library/core/src/net/ip_addr.rs#L1453
//
// Licensed: The MIT License (MIT)
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions: The above copyright
// notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
class Parser {
  state: string;

  constructor(input: string) {
    this.state = input;
  }

  readAtomically<T>(inner: (parser: this) => T | undefined) {
    const state = this.state;
    const result = inner(this);
    if (typeof result === "undefined") {
      this.state = state;
    }
    return result;
  }

  peakChar(): string | undefined {
    return this.state[0];
  }

  readChar(): string | undefined {
    const b = this.state[0];
    this.state = this.state.slice(1);
    return b;
  }

  readGivenChar(target: string) {
    return this.readAtomically((p) => {
      const c = p.readChar();
      if (c === target) {
        return c;
      }
    });
  }

  readSeparator<T>(sep: string, index: number, inner: (parser: this) => T) {
    return this.readAtomically((p) => {
      if (index > 0) {
        const c = p.readGivenChar(sep);
        if (typeof c === "undefined") {
          return;
        }
      }
      return inner(p);
    });
  }

  readNumber(radix: 10 | 16, maxDigits?: number, allowZeroPrefix: boolean = false) {
    return this.readAtomically((p) => {
      let result = 0;
      let digitCount = 0;
      const hasLeadingZero = p.peakChar() === "0";

      function nextCharAsDigit() {
        return p.readAtomically((p) => {
          const c = p.readChar();
          if (c) {
            const n = parseInt(c, radix);
            if (!isNaN(n)) {
              return n;
            }
          }
        });
      }

      for (let digit = nextCharAsDigit(); digit !== undefined; digit = nextCharAsDigit()) {
        result = result * radix;
        result = result + digit;
        digitCount += 1;
        if (typeof maxDigits !== "undefined") {
          if (digitCount > maxDigits) {
            return;
          }
        }
      }

      if (digitCount === 0) {
        return;
      } else if (!allowZeroPrefix && hasLeadingZero && digitCount > 1) {
        return;
      } else {
        return result;
      }
    });
  }

  readIpv4Address(): number[] | undefined {
    return this.readAtomically((p) => {
      const groups: number[] = [];
      for (let idx = 0; idx < 4; idx++) {
        const result = p.readSeparator(".", idx, (p) => {
          // Disallow octal number in IP string
          // https://tools.ietf.org/html/rfc6943#section-3.1.1
          return p.readNumber(10, 3, false);
        });
        if (result === undefined) {
          return;
        } else {
          groups.push(result);
        }
      }

      return groups;
    });
  }

  readIpv6Address(): Uint16Array | undefined {
    // Read a chunk of an IPv6 address into `groups`. Returns the number of
    // groups read, along with a bool indicating if an embedded trailing IPv4
    // address was read. Specifically, read a series of colon-separated IPv6
    // groups (0x0000 - 0xFFFF), with an optional trailing embedded IPv4 address
    const readGroups = (p: Parser, groups: Uint16Array): [number, boolean] => {
      const limit = groups.length;

      for (const i of groups.keys()) {
        // Try to read a trailing embedded IPv4 address. There must be at least
        // two groups left
        if (i < limit - 1) {
          const ipv4 = p.readSeparator(":", i, (p) => {
            const octets = p.readIpv4Address();
            // Out of range octets would overflow into other valid addresses.
            return octets?.every((octet) => octet <= 255) ? octets : undefined;
          });
          if (isIpv4Tuple(ipv4)) {
            const [one, two, three, four] = ipv4;
            groups[i + 0] = u16FromBytes([one, two]);
            groups[i + 1] = u16FromBytes([three, four]);
            return [i + 2, true];
          }
        }

        const group = p.readSeparator(":", i, (p) => p.readNumber(16, 4, true));

        if (typeof group !== "undefined") {
          groups[i] = group;
        } else {
          return [i, false];
        }
      }

      return [groups.length, false];
    };

    return this.readAtomically((p) => {
      // Read the front part of the address; either the whole thing, or up
      // to the first ::
      const head = new Uint16Array(8);
      const [headSize, headIpv4] = readGroups(p, head);

      if (headSize === 8) {
        return head;
      }

      // IPv4 part is not allowed before `::`
      if (headIpv4) {
        return;
      }

      // Read `::` if previous code parsed less than 8 groups.
      // `::` indicates one or more groups of 16 bits of zeros.
      if (typeof p.readGivenChar(":") === "undefined") {
        return;
      }
      if (typeof p.readGivenChar(":") === "undefined") {
        return;
      }

      // Read the back part of the address. The :: must contain at least one
      // set of zeroes, so our max length is 7.
      const tail = new Uint16Array(7);
      const limit = 8 - (headSize + 1);
      const [tailSize, _] = readGroups(p, tail.subarray(0, limit));

      head.set(tail.slice(0, tailSize), 8 - tailSize);

      return head;
    });
  }

  readScopeId() {
    return this.readAtomically((p) => {
      if (typeof p.readGivenChar("%") !== "undefined") {
        return p.readNumber(10, undefined, true);
      }
    });
  }
}

const IPV4_BROADCAST = u32FromBytes([255, 255, 255, 255]);

function isGlobalIpv4(
  s: unknown,
  proxies: ReadonlyArray<string | Cidr> | null | undefined,
): s is string {
  if (typeof s !== "string") {
    return false;
  }

  const parser = new Parser(s);
  const octets = parser.readIpv4Address();

  if (!isIpv4Tuple(octets)) {
    return false;
  }

  if (isTrustedProxy(octets, proxies)) {
    return false;
  }

  // Rust doesn't check the remaining state when parsing an IPv4. However, we
  // want to ensure we have exactly an IP (with optionally a port), so we parse
  // it and then check remaining parser state.
  if (parser.state.length !== 0) {
    return false;
  }

  // "This network"
  if (octets[0] === 0) {
    return false;
  }

  // Private IPv4 address ranges
  if (octets[0] === 10) {
    return false;
  }
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) {
    return false;
  }
  if (octets[0] === 192 && octets[1] === 168) {
    return false;
  }

  // Loopback address
  if (octets[0] === 127) {
    return false;
  }

  // Shared range
  if (octets[0] === 100 && (octets[1] & 0b1100_0000) === 0b0100_0000) {
    return false;
  }

  // Link-local range
  if (octets[0] === 169 && octets[1] === 254) {
    return false;
  }

  // addresses reserved for future protocols (`192.0.0.0/24`)
  if (octets[0] === 192 && octets[1] === 0 && octets[2] === 0) {
    return false;
  }

  // Documentation ranges
  if (octets[0] === 192 && octets[1] === 0 && octets[2] === 2) {
    return false;
  }
  if (octets[0] === 198 && octets[1] === 51 && octets[2] === 100) {
    return false;
  }
  if (octets[0] === 203 && octets[1] === 0 && octets[2] === 113) {
    return false;
  }

  // Benchmarking range
  if (octets[0] === 198 && (octets[1] & 0xfe) === 18) {
    return false;
  }

  const isBroadcast = u32FromBytes(octets) === IPV4_BROADCAST;
  // Reserved range
  if ((octets[0] & 240) === 240 && !isBroadcast) {
    return false;
  }

  // Broadcast address
  if (isBroadcast) {
    return false;
  }

  for (const octet of octets) {
    if (octet < 0 || octet > 255) {
      return false;
    }
  }

  return true;
}

function isGlobalIpv6(
  s: unknown,
  proxies: ReadonlyArray<string | Cidr> | null | undefined,
): s is string {
  if (typeof s !== "string") {
    return false;
  }

  const parser = new Parser(s);
  const segments = parser.readIpv6Address();

  if (!isIpv6Tuple(segments)) {
    return false;
  }

  if (isTrustedProxy(segments, proxies)) {
    return false;
  }

  // Rust doesn't check the remaining state when parsing an IPv6. However, we
  // want to ensure we have exactly an IP (with optionally a scope id), so we
  // parse it and then check remaining parser state.
  // TODO: We don't support an IPv6 address with a port because that seems to
  // require wrapping the address and scope in `[]`, e.g. `[:ffff%1]:8080`
  parser.readScopeId();
  if (parser.state.length !== 0) {
    return false;
  }

  // Unspecified address
  if (
    segments[0] === 0 &&
    segments[1] === 0 &&
    segments[2] === 0 &&
    segments[3] === 0 &&
    segments[4] === 0 &&
    segments[5] === 0 &&
    segments[6] === 0 &&
    segments[7] === 0
  ) {
    return false;
  }

  // Loopback address
  if (
    segments[0] === 0 &&
    segments[1] === 0 &&
    segments[2] === 0 &&
    segments[3] === 0 &&
    segments[4] === 0 &&
    segments[5] === 0 &&
    segments[6] === 0 &&
    segments[7] === 0x1
  ) {
    return false;
  }

  // IPv4-mapped Address (`::ffff:0:0/96`)
  if (
    segments[0] === 0 &&
    segments[1] === 0 &&
    segments[2] === 0 &&
    segments[3] === 0 &&
    segments[4] === 0 &&
    segments[5] === 0xffff
  ) {
    return false;
  }

  // IPv4-IPv6 Translat. (`64:ff9b:1::/48`)
  if (segments[0] === 0x64 && segments[1] === 0xff9b && segments[2] === 1) {
    return false;
  }

  // Discard-Only Address Block (`100::/64`)
  if (segments[0] === 0x100 && segments[1] === 0 && segments[2] === 0 && segments[3] === 0) {
    return false;
  }

  // IETF Protocol Assignments (`2001::/23`)
  if (segments[0] === 0x2001 && segments[1] < 0x200) {
    // Port Control Protocol Anycast (`2001:1::1`)
    if (
      segments[0] === 0x2001 &&
      segments[1] === 1 &&
      segments[2] === 0 &&
      segments[3] === 0 &&
      segments[4] === 0 &&
      segments[5] === 0 &&
      segments[6] === 0 &&
      segments[7] === 1
    ) {
      return true;
    }

    // Traversal Using Relays around NAT Anycast (`2001:1::2`)
    if (
      segments[0] === 0x2001 &&
      segments[1] === 1 &&
      segments[2] === 0 &&
      segments[3] === 0 &&
      segments[4] === 0 &&
      segments[5] === 0 &&
      segments[6] === 0 &&
      segments[7] === 2
    ) {
      return true;
    }

    // AMT (`2001:3::/32`)
    if (segments[0] === 0x2001 && segments[1] === 3) {
      return true;
    }

    // AS112-v6 (`2001:4:112::/48`)
    if (segments[0] === 0x2001 && segments[1] === 4 && segments[2] === 0x112) {
      return true;
    }

    // ORCHIDv2 (`2001:20::/28`)
    if (segments[0] === 0x2001 && segments[1] >= 0x20 && segments[1] <= 0x2f) {
      return true;
    }

    // Benchmarking range (and others)
    return false;
  }

  // Documentation range
  if (segments[0] === 0x2001 && segments[1] === 0xdb8) {
    return false;
  }

  // Unique local range
  if ((segments[0] & 0xfe00) === 0xfc00) {
    return false;
  }

  // Unicast link local range
  if ((segments[0] & 0xffc0) === 0xfe80) {
    return false;
  }

  return true;
}

function isGlobalIp(
  s: unknown,
  proxies: ReadonlyArray<string | Cidr> | null | undefined,
): s is string {
  if (isGlobalIpv4(s, proxies)) {
    return true;
  }

  if (isGlobalIpv6(s, proxies)) {
    return true;
  }

  return false;
}

/**
 * Socket-like interface.
 */
interface PartialSocket {
  remoteAddress?: string | null | undefined;
}

/**
 * Interface that looks like info.
 */
interface PartialInfo {
  remoteAddress?: string | null | undefined;
}

interface PartialIdentiy {
  sourceIp?: string | null | undefined;
}

/**
 * Interface that looks like a request context.
 */
interface PartialRequestContext {
  identity?: PartialIdentiy | null | undefined;
}

/**
 * Interface with `headers`.
 */
// TODO: do not export, merge into `RequestLike`.
export type HeaderLike = {
  /**
   * Headers.
   */
  headers: Headers | Record<string, string[] | string | undefined>;
};

/**
 * Interface that looks like a request,
 * of which `headers` is required and several other fields may exist.
 */
export type RequestLike = {
  /**
   * Some platforms pass `info`.
   */
  info?: PartialInfo | null | undefined;
  /**
   * Some platforms such as Cloudflare and Vercel provide `ip` directly on
   * `request`.
   */
  ip?: unknown;
  /**
   * Some platforms pass info in `requestContext`.
   */
  requestContext?: PartialRequestContext | null | undefined;
  /**
   * Some platforms pass a `socket`.
   */
  socket?: PartialSocket | null | undefined;
} & HeaderLike;

/**
 * Platform name.
 */
export type Platform = "cloudflare" | "firebase" | "fly-io" | "render" | "vercel";

/**
 * Format of a client IP header set by a proxy service.
 *
 * - `"ip"` — a single IP address (e.g. `CF-Connecting-IP`).
 * - `"ips"` — an `X-Forwarded-For`-style comma separated list, parsed
 *   tail-to-head.
 */
export type ClientIpFormat = "ip" | "ips";

/**
 * A client IP header set by a proxy service.
 */
export interface ClientIpHeader {
  /**
   * Header name (lower-case).
   */
  header: string;
  /**
   * How to parse the header value.
   */
  format: ClientIpFormat;
}

/**
 * A trusted proxy service (such as Cloudflare) sitting in front of the
 * application.
 *
 * Identified by IP range, with the header(s) that carry the real client IP.
 * Create one with a helper such as {@linkcode cloudflare} and include it in the
 * `proxies` array.
 */
export interface ProxyService {
  /**
   * Discriminant marking this entry as a proxy service.
   */
  kind: "service";
  /**
   * Name of the service (such as `"cloudflare"`).
   */
  name: string;
  /**
   * IP addresses and CIDR ranges that identify this service.
   */
  ranges: ReadonlyArray<string | Cidr>;
  /**
   * Header(s) this service uses to relay the real client IP, in priority order.
   */
  clientIp: ReadonlyArray<ClientIpHeader>;
}

/**
 * Configuration.
 */
export interface Options {
  /**
   * Platform the code is running on;
   * used to allow only known more trustworthy headers.
   */
  platform?: Platform | null | undefined;
  /**
   * Trusted proxies.
   *
   * IP addresses and CIDR ranges are treated as trusted load balancers or
   * proxies and skipped when finding the client IP. Proxy services created with
   * a helper such as {@linkcode cloudflare} additionally declare which header
   * carries the real client IP.
   */
  proxies?: ReadonlyArray<string | Cidr | ProxyService> | null | undefined;
}

/** Options for framework integrations resolving a client IP. */
export interface ResolveOptions extends Options {
  /**
   * Independently trusted client IP supplied by the application.
   *
   * A non-empty malformed value throws. An empty string means "not supplied"
   * for compatibility and automatic detection continues.
   */
  ipSrc?: string | null | undefined;
  /** Enable the `X-Arcjet-Ip` override and loopback fallback for development. */
  development?: boolean | null | undefined;
}

/**
 * Where Arcjet obtained a client IP address.
 *
 * `unverified-header` means a forwarding header was used without a trusted
 * direct peer. `verified` in {@linkcode ClientIpDetails} describes that source
 * relationship; it does not certify the surrounding network configuration.
 */
export type ClientIpProvenance =
  | "direct"
  | "platform"
  | "trusted-proxy"
  | "unverified-header"
  | "manual"
  | "development"
  | "request"
  | "none";

/** Debug information about Arcjet's client IP selection. */
export interface ClientIpDetails {
  /** Selected IPv4/IPv6 address, or an empty string when none was found. */
  ip: string;
  /** Where Arcjet obtained `ip`. */
  provenance: ClientIpProvenance;
  /** Whether the SDK tied the source to a direct request or trusted path. */
  verified: boolean;
  /** Lowercase source header when a header supplied `ip`. */
  header?: string | undefined;
}

/** Logger shape used by client-IP diagnostics. */
export interface ClientIpLogger {
  debug(facets: Record<string, unknown>, message: string): void;
  warn(facets: Record<string, unknown>, message: string): void;
}

/**
 * Create a provenance reporter for one Arcjet client instance.
 *
 * Every call emits debug facets. The first `unverified-header` result emits one
 * warning for the lifetime of this reporter; later results still emit debug
 * data.
 *
 * @example
 * ```ts
 * const report = createClientIpDiagnostics(log);
 * report(findIpDetails(request));
 * ```
 */
export function createClientIpDiagnostics(log: ClientIpLogger) {
  let warnedForUnverifiedHeader = false;
  return function reportClientIp(details: ClientIpDetails): void {
    log.debug(
      {
        client_ip_provenance: details.provenance,
        client_ip_verified: details.verified,
        client_ip_header: details.header,
      },
      "Arcjet client IP resolved",
    );
    if (details.provenance !== "unverified-header" || warnedForUnverifiedHeader) {
      return;
    }
    warnedForUnverifiedHeader = true;
    log.warn(
      {
        client_ip_provenance: details.provenance,
        client_ip_header: details.header,
      },
      "Arcjet resolved the client IP from an unverified forwarding header. Ensure a trusted proxy overwrites or safely appends forwarding headers, configure `proxies`, use a proxy-service helper, or pass a validated `ipSrc`. See https://docs.arcjet.com/best-practices#configure-proxies-and-load-balancers",
    );
  };
}

function ipDetails(
  ip: string,
  provenance: ClientIpProvenance,
  verified: boolean,
  header?: string,
): ClientIpDetails {
  return typeof header === "string"
    ? { ip, provenance, verified, header }
    : { ip, provenance, verified };
}

function configuredProxyMatches(
  value: unknown,
  proxies: ReadonlyArray<string | Cidr>,
  services: ReadonlyArray<ProxyService>,
): boolean {
  const segments = parseIp(normalizeIp(value));
  if (!segments) return false;
  if (isTrustedProxy(Array.from(segments), proxies)) {
    return true;
  }
  return services.some((service) => isTrustedProxy(Array.from(segments), service.ranges));
}

function isHeaders(val: HeaderLike["headers"]): val is Headers {
  return typeof val.get === "function";
}

function getHeader(headers: HeaderLike["headers"], headerKey: string) {
  if (isHeaders(headers)) {
    return headers.get(headerKey);
  } else {
    const headerValue = headers[headerKey];
    if (Array.isArray(headerValue)) {
      return headerValue.join(",");
    } else {
      return headerValue;
    }
  }
}

// Heavily based on https://github.com/pbojinov/request-ip
//
// Licensed: The MIT License (MIT) Copyright (c) 2022 Petar Bojinov -
// petarbojinov+github@gmail.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions: The above copyright
// notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * Find a client IP address and explain its provenance.
 *
 * This function is side-effect-free: it does not log or send a decision. When
 * no platform is selected and only a forwarding header supplies an address,
 * the result uses `provenance: "unverified-header"` and `verified: false`.
 *
 * IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) are treated as, and returned
 * as, the IPv4 address they stand for. Ports are dropped.
 *
 * @example
 * ```ts
 * const details = findIpDetails(
 *   { headers: request.headers, socket: request.socket },
 *   { proxies: ["10.0.0.0/8"] },
 * );
 * console.log(details.ip, details.provenance, details.verified, details.header);
 * ```
 *
 * @param request
 *   Request-like object.
 * @param [options]
 *   Configuration (optional).
 * @returns
 *   Found IP address; empty string if not found.
 */
export function findIpDetails(request: RequestLike, options?: Options | null): ClientIpDetails {
  const { platform, proxies: rawProxies } = options || {};
  const proxies: Array<Cidr | string> = [];
  const services: Array<ProxyService> = [];

  if (Array.isArray(rawProxies)) {
    for (const cidrOrIp of rawProxies) {
      if (typeof cidrOrIp === "string") {
        proxies.push(parseProxy(cidrOrIp));
      }

      if (isIpv4Cidr(cidrOrIp) || isIpv6Cidr(cidrOrIp)) {
        proxies.push(cidrOrIp);
      }

      if (isProxyService(cidrOrIp)) {
        // Parse any CIDR range strings to `Cidr` so they match by range rather
        // than exact string equality.
        const ranges: Array<string | Cidr> = [];
        for (const range of cidrOrIp.ranges) {
          ranges.push(typeof range === "string" ? parseProxy(range) : range);
        }
        services.push({ ...cidrOrIp, ranges });
      }
    }
  }

  // A framework's `request.ip` may already be derived from forwarding headers.
  // Prefer transport-level peer fields when present so a spoofed request value
  // cannot upgrade another forwarding header to `trusted-proxy` provenance.
  const directPeer = request.socket?.remoteAddress ?? request.info?.remoteAddress ?? request.ip;
  // Whether every hop seen so far is a configured proxy.
  let hopsTrusted = configuredProxyMatches(directPeer, proxies, services);

  // Prefer anything available via the platform over headers since headers can
  // be set by users. Only if we don't have an IP available in `request` do we
  // search the `headers`.
  const ipFromRequest = resolveCandidate(request.ip, services, proxies, request.headers);
  if (ipFromRequest) {
    return ipDetails(
      ipFromRequest,
      configuredProxyMatches(request.ip, proxies, services) ? "trusted-proxy" : "request",
      true,
    );
  }

  const socketRemoteAddress = resolveCandidate(
    request.socket?.remoteAddress,
    services,
    proxies,
    request.headers,
  );
  if (socketRemoteAddress) {
    return ipDetails(
      socketRemoteAddress,
      configuredProxyMatches(request.socket?.remoteAddress, proxies, services)
        ? "trusted-proxy"
        : "direct",
      true,
    );
  }

  const infoRemoteAddress = resolveCandidate(
    request.info?.remoteAddress,
    services,
    proxies,
    request.headers,
  );
  if (infoRemoteAddress) {
    return ipDetails(
      infoRemoteAddress,
      configuredProxyMatches(request.info?.remoteAddress, proxies, services)
        ? "trusted-proxy"
        : "direct",
      true,
    );
  }

  // AWS Api Gateway + Lambda
  const requestContextIdentitySourceIp = resolveCandidate(
    request.requestContext?.identity?.sourceIp,
    services,
    proxies,
    request.headers,
  );
  if (requestContextIdentitySourceIp) {
    return ipDetails(requestContextIdentitySourceIp, "request", true);
  }

  // Validate we have some object for `request.headers`
  if (typeof request.headers !== "object" || request.headers === null) {
    return ipDetails("", "none", false);
  }

  // Platform-specific headers should only be accepted when we can determine
  // that we are running on that platform. For example, the `CF-Connecting-IP`
  // header should only be accepted when running on Cloudflare; otherwise, it
  // can be spoofed.

  if (platform === "cloudflare") {
    // CF-Connecting-IPv6: https://developers.cloudflare.com/fundamentals/reference/http-request-headers/#cf-connecting-ipv6
    const cfConnectingIpv6 = getHeader(request.headers, "cf-connecting-ipv6");
    if (isGlobalIpv6(cfConnectingIpv6, proxies)) {
      return ipDetails(cfConnectingIpv6, "platform", true, "cf-connecting-ipv6");
    }

    // CF-Connecting-IP: https://developers.cloudflare.com/fundamentals/reference/http-request-headers/#cf-connecting-ip
    const cfConnectingIp = normalizeIp(getHeader(request.headers, "cf-connecting-ip"));
    if (isGlobalIp(cfConnectingIp, proxies)) {
      return ipDetails(cfConnectingIp, "platform", true, "cf-connecting-ip");
    }

    // If we are using a platform check and don't have a Global IP, we exit
    // early with an empty IP since the more generic headers shouldn't be
    // trusted over the platform-specific headers.
    return ipDetails("", "none", false);
  }

  // Firebase https://github.com/arcjet/arcjet-js/issues/5383
  if (platform === "firebase") {
    const fahClientIp = resolveCandidate(
      getHeader(request.headers, "x-fah-client-ip"),
      services,
      proxies,
      request.headers,
    );
    if (fahClientIp) {
      return ipDetails(fahClientIp, "platform", true, "x-fah-client-ip");
    }

    // https://cloud.google.com/functions/docs/reference/headers#x-forwarded-for
    // (and https://github.com/arcjet/arcjet-js/issues/5383).
    // The last are probably going to be proxies which have to be filtered with
    // `proxies`.
    const xForwardedFor = getHeader(request.headers, "x-forwarded-for");
    const xForwardedForItems = parseXForwardedFor(xForwardedFor);
    // oxlint-disable-next-line unicorn/no-array-reverse
    for (const item of xForwardedForItems.reverse()) {
      const resolved = resolveCandidate(item, services, proxies, request.headers);
      if (resolved) {
        return ipDetails(resolved, "platform", true, "x-forwarded-for");
      }
    }

    // If we are using a platform check and don't have a Global IP, we exit
    // early with an empty IP since the more generic headers shouldn't be
    // trusted over the platform-specific headers.
    return ipDetails("", "none", false);
  }

  // Fly.io: https://fly.io/docs/machines/runtime-environment/#fly_app_name
  if (platform === "fly-io") {
    // Fly-Client-IP: https://fly.io/docs/networking/request-headers/#fly-client-ip
    const flyClientIp = resolveCandidate(
      getHeader(request.headers, "fly-client-ip"),
      services,
      proxies,
      request.headers,
    );
    if (flyClientIp) {
      return ipDetails(flyClientIp, "platform", true, "fly-client-ip");
    }

    // If we are using a platform check and don't have a Global IP, we exit
    // early with an empty IP since the more generic headers shouldn't be
    // trusted over the platform-specific headers.
    return ipDetails("", "none", false);
  }

  if (platform === "vercel") {
    // https://vercel.com/docs/edge-network/headers/request-headers#x-real-ip
    // Also used by `@vercel/functions`, see:
    // https://github.com/vercel/vercel/blob/d7536d52c87712b1b3f83e4b0fd535a1fb7e384c/packages/functions/src/headers.ts#L12
    const xRealIp = resolveCandidate(
      getHeader(request.headers, "x-real-ip"),
      services,
      proxies,
      request.headers,
    );
    if (xRealIp) {
      return ipDetails(xRealIp, "platform", true, "x-real-ip");
    }

    // https://vercel.com/docs/edge-network/headers/request-headers#x-vercel-forwarded-for
    // By default, it seems this will be 1 address, but they discuss trusted
    // proxy forwarding so we try to parse it like normal. See
    // https://vercel.com/docs/edge-network/headers/request-headers#custom-x-forwarded-for-ip
    const xVercelForwardedFor = getHeader(request.headers, "x-vercel-forwarded-for");
    const xVercelForwardedForItems = parseXForwardedFor(xVercelForwardedFor);
    // As per MDN X-Forwarded-For Headers documentation at
    // https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Forwarded-For
    // We may find more than one IP in the `x-forwarded-for` header. Since the
    // first IP will be closest to the user (and the most likely to be spoofed),
    // we want to iterate tail-to-head so we reverse the list.
    // oxlint-disable-next-line unicorn/no-array-reverse
    for (const item of xVercelForwardedForItems.reverse()) {
      const resolved = resolveCandidate(item, services, proxies, request.headers);
      if (resolved) {
        return ipDetails(resolved, "platform", true, "x-vercel-forwarded-for");
      }
    }

    // https://vercel.com/docs/edge-network/headers/request-headers#x-forwarded-for
    // By default, it seems this will be 1 address, but they discuss trusted
    // proxy forwarding so we try to parse it like normal. See
    // https://vercel.com/docs/edge-network/headers/request-headers#custom-x-forwarded-for-ip
    const xForwardedFor = getHeader(request.headers, "x-forwarded-for");
    const xForwardedForItems = parseXForwardedFor(xForwardedFor);
    // As per MDN X-Forwarded-For Headers documentation at
    // https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Forwarded-For
    // We may find more than one IP in the `x-forwarded-for` header. Since the
    // first IP will be closest to the user (and the most likely to be spoofed),
    // we want to iterate tail-to-head so we reverse the list.
    // oxlint-disable-next-line unicorn/no-array-reverse
    for (const item of xForwardedForItems.reverse()) {
      const resolved = resolveCandidate(item, services, proxies, request.headers);
      if (resolved) {
        return ipDetails(resolved, "platform", true, "x-forwarded-for");
      }
    }

    // If we are using a platform check and don't have a Global IP, we exit
    // early with an empty IP since the more generic headers shouldn't be
    // trusted over the platform-specific headers.
    return ipDetails("", "none", false);
  }

  if (platform === "render") {
    // True-Client-IP: https://community.render.com/t/what-number-of-proxies-sit-in-front-of-an-express-app-deployed-on-render/35981/2
    const trueClientIp = resolveCandidate(
      getHeader(request.headers, "true-client-ip"),
      services,
      proxies,
      request.headers,
    );
    if (trueClientIp) {
      return ipDetails(trueClientIp, "platform", true, "true-client-ip");
    }

    // If we are using a platform check and don't have a Global IP, we exit
    // early with an empty IP since the more generic headers shouldn't be
    // trusted over the platform-specific headers.
    return ipDetails("", "none", false);
  }

  // Load-balancers (AWS ELB) or proxies.
  const xForwardedFor = getHeader(request.headers, "x-forwarded-for");
  const xForwardedForItems = parseXForwardedFor(xForwardedFor);
  // As per MDN X-Forwarded-For Headers documentation at
  // https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Forwarded-For
  // We may find more than one IP in the `x-forwarded-for` header. Since the
  // first IP will be closest to the user (and the most likely to be spoofed),
  // we want to iterate tail-to-head so we reverse the list.
  // oxlint-disable-next-line unicorn/no-array-reverse
  for (const item of xForwardedForItems.reverse()) {
    const resolved = resolveCandidate(item, services, proxies, request.headers);
    if (resolved) {
      return ipDetails(
        resolved,
        hopsTrusted ? "trusted-proxy" : "unverified-header",
        hopsTrusted,
        "x-forwarded-for",
      );
    }
    // Entries are verified only while every later hop is a configured proxy.
    if (item !== "" && !configuredProxyMatches(item, proxies, services)) {
      hopsTrusted = false;
    }
  }

  // Only `X-Forwarded-For` records each hop, so the headers below are never
  // verified.

  // Standard headers used by Amazon EC2, Heroku, and others.
  const xClientIp = resolveCandidate(
    getHeader(request.headers, "x-client-ip"),
    services,
    proxies,
    request.headers,
  );
  if (xClientIp) {
    return ipDetails(xClientIp, "unverified-header", false, "x-client-ip");
  }

  // DigitalOcean.
  // DO-Connecting-IP: https://www.digitalocean.com/community/questions/app-platform-client-ip
  const doConnectingIp = resolveCandidate(
    getHeader(request.headers, "do-connecting-ip"),
    services,
    proxies,
    request.headers,
  );
  if (doConnectingIp) {
    return ipDetails(doConnectingIp, "unverified-header", false, "do-connecting-ip");
  }

  // Fastly and Firebase hosting header (When forwared to cloud function)
  // Fastly-Client-IP
  const fastlyClientIp = resolveCandidate(
    getHeader(request.headers, "fastly-client-ip"),
    services,
    proxies,
    request.headers,
  );
  if (fastlyClientIp) {
    return ipDetails(fastlyClientIp, "unverified-header", false, "fastly-client-ip");
  }

  // Akamai
  // True-Client-IP
  const trueClientIp = resolveCandidate(
    getHeader(request.headers, "true-client-ip"),
    services,
    proxies,
    request.headers,
  );
  if (trueClientIp) {
    return ipDetails(trueClientIp, "unverified-header", false, "true-client-ip");
  }

  // Default nginx proxy/fcgi; alternative to x-forwarded-for, used by some proxies
  // X-Real-IP
  const xRealIp = resolveCandidate(
    getHeader(request.headers, "x-real-ip"),
    services,
    proxies,
    request.headers,
  );
  if (xRealIp) {
    return ipDetails(xRealIp, "unverified-header", false, "x-real-ip");
  }

  // Rackspace LB and Riverbed's Stingray?
  const xClusterClientIp = resolveCandidate(
    getHeader(request.headers, "x-cluster-client-ip"),
    services,
    proxies,
    request.headers,
  );
  if (xClusterClientIp) {
    return ipDetails(xClusterClientIp, "unverified-header", false, "x-cluster-client-ip");
  }

  const xForwarded = resolveCandidate(
    getHeader(request.headers, "x-forwarded"),
    services,
    proxies,
    request.headers,
  );
  if (xForwarded) {
    return ipDetails(xForwarded, "unverified-header", false, "x-forwarded");
  }

  const forwardedFor = resolveCandidate(
    getHeader(request.headers, "forwarded-for"),
    services,
    proxies,
    request.headers,
  );
  if (forwardedFor) {
    return ipDetails(forwardedFor, "unverified-header", false, "forwarded-for");
  }

  const forwarded = resolveCandidate(
    getHeader(request.headers, "forwarded"),
    services,
    proxies,
    request.headers,
  );
  if (forwarded) {
    return ipDetails(forwarded, "unverified-header", false, "forwarded");
  }

  // Google Cloud App Engine
  // X-Appengine-User-IP: https://cloud.google.com/appengine/docs/standard/reference/request-headers?tab=node.js
  const xAppEngineUserIp = resolveCandidate(
    getHeader(request.headers, "x-appengine-user-ip"),
    services,
    proxies,
    request.headers,
  );
  if (xAppEngineUserIp) {
    return ipDetails(xAppEngineUserIp, "unverified-header", false, "x-appengine-user-ip");
  }

  return ipDetails("", "none", false);
}

/** Find a client IP address while preserving the legacy string API. */
export function findIp(request: RequestLike, options?: Options | null): string {
  return findIpDetails(request, options).ip;
}

/**
 * Resolve a client IP including manual and development-mode overrides.
 *
 * `ipSrc` has highest precedence. A non-empty malformed value throws; an empty
 * string preserves the legacy "not supplied" behavior. This function does not
 * log or send a decision.
 *
 * @example
 * ```ts
 * const details = resolveClientIp(
 *   { headers: request.headers, socket: request.socket },
 *   { ipSrc: trustedClientIp, proxies: ["10.0.0.0/8"] },
 * );
 * ```
 *
 * @throws {Error}
 *   If a non-empty `ipSrc` is not a valid IPv4 or IPv6 address.
 */
export function resolveClientIp(
  request: RequestLike,
  options?: ResolveOptions | null,
): ClientIpDetails {
  const { ipSrc, development, platform, proxies } = options ?? {};
  if (typeof ipSrc === "string" && ipSrc !== "") {
    if (!isValidIp(ipSrc)) {
      throw new Error(
        `Invalid ipSrc: expected an IPv4 or IPv6 address, got ${JSON.stringify(ipSrc)}`,
      );
    }
    return { ip: ipSrc, provenance: "manual", verified: true };
  }
  if (development) {
    const value = getHeader(request.headers, "x-arcjet-ip");
    if (typeof value === "string" && value !== "") {
      return {
        ip: value,
        provenance: "development",
        verified: false,
        header: "x-arcjet-ip",
      };
    }
  }
  const details = findIpDetails(request, { platform, proxies });
  if (details.ip === "" && development) {
    return { ip: "127.0.0.1", provenance: "development", verified: false };
  }
  return details;
}

/**
 * One of the CIDR ranges.
 */
export type Cidr = Ipv4Cidr | Ipv6Cidr;

export { cloudflare } from "./cloudflare.js";
export type { CloudflareOptions } from "./cloudflare.js";

/**
 * Find an IP address.
 *
 * @deprecated
 *   Use the named export `findIp` instead.
 */
export default findIp;
