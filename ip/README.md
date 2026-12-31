<!-- trunk-ignore-all(markdownlint/MD024) -->
<!-- trunk-ignore-all(markdownlint/MD001) -->

<a href="https://arcjet.com" target="_arcjet-home">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://arcjet.com/logo/arcjet-dark-lockup-voyage-horizontal.svg">
    <img src="https://arcjet.com/logo/arcjet-light-lockup-voyage-horizontal.svg" alt="Arcjet Logo" height="128" width="auto">
  </picture>
</a>

# `@arcjet/ip`

<p>
  <a href="https://www.npmjs.com/package/@arcjet/ip">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/v/%40arcjet%2Fip?style=flat-square&label=%E2%9C%A6Aj&labelColor=000000&color=5C5866">
      <img alt="npm badge" src="https://img.shields.io/npm/v/%40arcjet%2Fip?style=flat-square&label=%E2%9C%A6Aj&labelColor=ECE6F0&color=ECE6F0">
    </picture>
  </a>
</p>

[Arcjet][arcjet] utilities for finding the originating IP of a request.

- [npm package (`@arcjet/ip`)](https://www.npmjs.com/package/@arcjet/ip)
- [GitHub source code (`ip/` in `arcjet/arcjet-js`)](https://github.com/arcjet/arcjet-js/tree/main/ip)

## What is this?

This is an internal utility to help us deal with IP addresses.
It includes code from the Rust standard library code to parse
[IPv4 and IPv6][rust-parser] and also contains some code from
[`pbojinov/request-ip`][request-ip].
We turned the Rust IP parser into TypeScript so that we have the exact same
functionality in both languages.
Similar functionality in alternative JavaScript libraries often uses regular
expressions but those can cause ReDoS attacks.
We sidestep that problem because the Rust IP parser algorithm does not use
regular expressions.
We chose to copy code from `request-ip` so that we only keep the functionality
that we use and keep our dependency tree as light as possible.
Our code is different: if we know we are running on Cloudflare for example then
we do not trust headers typically set by fly.io.

## When should I use this?

You should not use this but use one of the alternatives instead.
This package matches our current needs which are likely different from yours.

## Install

This package is ESM only.
Install with npm in Node.js:

```sh
npm install @arcjet/ip
```

## Use

```ts
import { findIp } from "@arcjet/ip";

const ip = findIp({ headers: { "x-real-ip": "1.1.1.1" } });
console.log(ip); // => "1.1.1.1"
```

## API

This package exports the identifiers
[`findIp`][api-find-ip],
[`findIpDetails`][api-find-ip-details],
[`resolveClientIp`][api-resolve-client-ip],
[`parseProxy`][api-parse-proxy], and `cloudflare`.
The default export is [`findIp`][api-find-ip].

This package exports the [TypeScript][] types
[`Cidr`][api-cidr],
[`ClientIpDetails`][api-client-ip-details],
[`ClientIpProvenance`][api-client-ip-provenance],
[`Options`][api-options],
[`Platform`][api-platform],
[`RequestLike`][api-request-like], and
[`ResolveOptions`][api-resolve-options].

### `Cidr`

This type represents a parsed CIDR range that you can use as a trusted proxy.

###### Type

```ts
type Cidr = Ipv4Cidr | Ipv6Cidr;
// Where each is an instance roughly equivalent to
// `{bits: number, partSize: 8 | 16, parts: Array<number>, type: "v4" | "v6"}`,
// with a `contains` function that can be passed an array of octets.
```

### `Options`

You can pass these options to configure how `findIp` looks up the client IP.

###### Fields

- `platform` ([`Platform`][api-platform], optional)
  — the platform your code is running on; we use this to only trust
  headers that are known to be set by that platform
- `proxies` (`Array<Cidr | ProxyService | string>`, optional)
  — trusted proxies to skip when resolving the client IP, including the one that
  connects to your app; IPv4 entries also match IPv4 peers reported as
  `::ffff:a.b.c.d`, but `::/0` does not; if a proxy connects from a public
  address that is not listed, the proxy's address is returned

### `Platform`

This type represents the platform names that `findIp` recognizes.

###### Type

```ts
type Platform = "cloudflare" | "firebase" | "fly-io" | "render" | "vercel";
```

### `RequestLike`

This type represents a request-like object that `findIp` can extract an IP
address from. It supports several shapes because different platforms expose
request information differently.

###### Fields

- `headers` (`Headers | Record<string, Array<string> | string | undefined>`)
  — the request headers
- `info` (`{remoteAddress?: string}`, optional)
  — some platforms pass connection info here
- `ip` (`unknown`, optional)
  — some platforms provide the IP directly on the request object
- `requestContext` (`{identity?: {sourceIp?: string}}`, optional)
  — some platforms pass a request context with identity info
- `socket` (`{remoteAddress?: string}`, optional)
  — some platforms pass a socket with the remote address

### `findIp(request[, options])`

Finds the client IP address from a request-like object. If you pass a
`platform` in the options, we only trust headers that are known to be set
by that platform. Those headers come first, then the connecting address. Set
`platform` only when every request goes through that platform.

###### Parameters

- `request` ([`RequestLike`][api-request-like])
  — the request to extract an IP from
- `options` ([`Options`][api-options], optional)
  — configuration for platform and trusted proxies

###### Returns

The found IP address (`string`), or an empty string if no IP could be
determined.

### `ClientIpDetails`

The result of `findIpDetails` and `resolveClientIp` includes `ip` (an empty
string when none was found), `provenance`, and `verified`. It also includes
`header` when a request header supplied the address. `verified` describes
whether the source was tied to a direct request or trusted path; it does not
certify the surrounding network configuration. A proxy that passes on a
client's `X-Forwarded-For` unchanged still produces a `verified` address.

### `ClientIpProvenance`

The source of an address, such as `direct`, `platform`, `trusted-proxy`,
`unverified-header`, `manual`, `development`, `request`, or `none`.

### `ResolveOptions`

The [`Options`][api-options] fields plus `ipSrc` (a validated manual client
IP) and `development` (which enables the `X-Arcjet-Ip` override and loopback
fallback).

### `findIpDetails(request[, options])`

Resolves an address from a request with the same options as `findIp`, and
returns [`ClientIpDetails`][api-client-ip-details] describing its source. The
function does not log or send a decision.

An address from a header that the selected `platform` sets has
`provenance: "platform"`. An address from `X-Forwarded-For` has
`provenance: "trusted-proxy"` when the direct peer and every later entry are in
`proxies`, as does one from the header of a proxy service, such as
`cloudflare()`, that connected to your app. Any other address from a forwarding
header, including `X-Real-IP` from a trusted proxy, has
`provenance: "unverified-header"` and `verified: false`.

An IPv4-mapped IPv6 address such as `::ffff:1.1.1.1`, which Node.js reports for
IPv4 clients of a dual-stack server, is treated as and returned as the IPv4
address `1.1.1.1`.

### `resolveClientIp(request[, options])`

Resolves an address with [`ResolveOptions`][api-resolve-options] and returns
[`ClientIpDetails`][api-client-ip-details]. A non-empty `ipSrc` takes
precedence and must be a valid IPv4 or IPv6 address; an invalid value throws.
The function does not log or send a decision.

### `parseProxy(value)`

Parses a CIDR address string into a [`Cidr`][api-cidr] object, or returns
the value as-is if it is a plain IP address. You can use this to build a
list of trusted proxies. A range inside `::ffff:0:0/96` becomes the IPv4 range
it stands for.

###### Parameters

- `value` (`string`)
  — an IP address or CIDR range to parse

###### Returns

A parsed [`Cidr`][api-cidr] if the value is a range, or the given `value`
string if it is a plain IP.

## Considerations

The IP should not be trusted as it can be spoofed in most cases, especially when
loaded via the `Headers` object. We apply additional platform guards if a
platform is supplied in the `options` argument.

If a private/internal address is encountered, it will be skipped. If only those
are detected, an empty string is returned.

## License

[Apache License, Version 2.0][apache-license] © [Arcjet Labs, Inc.][arcjet]

Derivative work based on [`Parser` in `std::net`][rust-parser],
[`is_global` on `Ipv4Addr`][rust-ipv4-is-global], and
[`is_global` on `Ipv6Addr`][rust-ipv6-is-global]
from `rust-lang/rust`,
dual licensed under [MIT][rust-license-mit] and
[Apache-2.0][rust-license-apache] © contributors.
Our work ports to TypeScript so that we have the same functionality in both
languages.

Derivative work based on [`getClientIp` from `request-ip`][request-ip-client-ip]
licensed under [MIT][request-ip-license] © Petar Bojinov.
Our work cherry picks only what we need.

[api-cidr]: #cidr
[api-client-ip-details]: #clientipdetails
[api-client-ip-provenance]: #clientipprovenance
[api-find-ip]: #findiprequest-options
[api-find-ip-details]: #findipdetailsrequest-options
[api-options]: #options
[api-parse-proxy]: #parseproxyvalue
[api-platform]: #platform
[api-request-like]: #requestlike
[api-resolve-client-ip]: #resolveclientiprequest-options
[api-resolve-options]: #resolveoptions
[arcjet]: https://arcjet.com
[request-ip-client-ip]: https://github.com/pbojinov/request-ip/blob/e1d0f4b/src/index.js#L55
[request-ip-license]: https://github.com/pbojinov/request-ip/blob/e1d0f4b/LICENSE.md
[request-ip]: https://github.com/pbojinov/request-ip
[rust-ipv4-is-global]: https://github.com/rust-lang/rust/blob/87e1447/library/core/src/net/ip_addr.rs#L749
[rust-ipv6-is-global]: https://github.com/rust-lang/rust/blob/87e1447/library/core/src/net/ip_addr.rs#L1453
[rust-license-apache]: https://github.com/rust-lang/rust/blob/07921b5/LICENSE-APACHE
[rust-license-mit]: https://github.com/rust-lang/rust/blob/07921b5/LICENSE-MIT
[rust-parser]: https://github.com/rust-lang/rust/blob/07921b5/library/core/src/net/parser.rs#L34
[typescript]: https://www.typescriptlang.org/
[apache-license]: http://www.apache.org/licenses/LICENSE-2.0
