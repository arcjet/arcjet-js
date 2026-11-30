<!-- trunk-ignore-all(markdownlint/MD001) -->

<a href="https://arcjet.com" target="_arcjet-home">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://arcjet.com/logo/arcjet-dark-lockup-voyage-horizontal.svg">
    <img src="https://arcjet.com/logo/arcjet-light-lockup-voyage-horizontal.svg" alt="Arcjet Logo" height="128" width="auto">
  </picture>
</a>

# `@arcjet/redact`

<p>
  <a href="https://www.npmjs.com/package/@arcjet/redact">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/v/%40arcjet%2Fredact?style=flat-square&label=%E2%9C%A6Aj&labelColor=000000&color=5C5866">
      <img alt="npm badge" src="https://img.shields.io/npm/v/%40arcjet%2Fredact?style=flat-square&label=%E2%9C%A6Aj&labelColor=ECE6F0&color=ECE6F0">
    </picture>
  </a>
</p>

> [!WARNING]
> `@arcjet/redact` is deprecated and no longer maintained. Existing versions keep
> working, but they will not receive fixes, including security fixes, and
> the package will be removed from this repository.

[Arcjet][arcjet] helps developers protect their apps in just a few lines of
code. Implement rate limiting, bot protection, email verification, and defense
against common attacks.

This is the [Arcjet][arcjet] TypeScript and JavaScript sensitive information
redaction library.

- [npm package (`@arcjet/redact`)](https://www.npmjs.com/package/@arcjet/redact)
- [GitHub source code (`redact/` in `arcjet/arcjet-js`)](https://github.com/arcjet/arcjet-js/tree/main/redact)

See [`docs.arcjet.com`][redact-ref] for more on the API.

## What is this?

This package provides functionality to redact sensitive info.
The work is done in WebAssembly but is called here from JavaScript.

The WebAssembly files are in [`@arcjet/redact-wasm`][github-arcjet-redact-wasm].
For more info on why we maintain our WebAssembly and JavaScript projects like
this,
see [“What is this?” in the readme of
`@arcjet/analyze-wasm`][github-arcjet-analyze-wasm-what].

## When should I use this?

You can use this package to redact sensitive information locally.
You can redact email addresses, credit card numbers, and more.
It is also possible to reverse the process: to un-redact what was found.

## Install

This package is ESM only.
Install with npm in Node.js:

```sh
npm install @arcjet/redact
```

## Use

```ts
import { redact } from "@arcjet/redact";

const value = "Hi, my name is John and my email adress is john@example.com";

const [redacted, unredact] = await redact(value, {
  entities: ["email", "phone-number"],
});
console.log(redacted);
// => "Hi, my name is John and my email adress is <Redacted email #0>"

const unredacted = unredact("Your email address is <Redacted email #0>");
console.log(unredacted); // "Your email address is john@example.com"
```

## API

This package exports the identifiers
[`redact`][api-redact].
There is no default export.

This package exports the [TypeScript][] types
[`ArcjetSensitiveInfoType`][api-arcjet-sensitive-info-type] and
[`RedactOptions`][api-redact-options].

### `ArcjetSensitiveInfoType`

This type represents the kinds of sensitive information that can be detected
out of the box.

###### Type

```ts
type ArcjetSensitiveInfoType =
  | "credit-card-number"
  | "email"
  | "ip-address"
  | "phone-number";
```

### `RedactOptions`

You can pass these options to configure how `redact` works.

###### Fields

- `contextWindowSize` (`number`, default: `1`)
  — the number of tokens to consider for context
- `detect` (`(tokens: string[]) => ReadonlyArray<string | undefined>`, optional)
  — a custom detection function to identify sensitive information; it must
  return one entry per token, in order, with `undefined` for a token that is
  not sensitive
- `entities` (`Array<string>`, default: all builtin and detect entities)
  — which entities to redact; this includes the builtin
  [`ArcjetSensitiveInfoType`][api-arcjet-sensitive-info-type]s and
  any custom types returned by your `detect` function; a name that is not
  built in requires `detect`, otherwise `redact` throws
- `replace` (`(entity: string, plaintext: string) => string | undefined`, optional)
  — a custom replace function to control how sensitive information is
  redacted

### `redact(candidate[, options])`

Redacts sensitive information in a string. You can use the returned
`unredact` function to restore the original values later.

###### Parameters

- `candidate` (`string`)
  — the string to redact
- `options` ([`RedactOptions`][api-redact-options], optional)
  — configuration for what to redact and how

###### Returns

This function returns a `Promise` that resolves to a tuple with the redacted
string and a function to unredact it (`Promise<[string, Unredact]>`).

The promise rejects when:

- an entity name in `entities` is not built in and there is no `detect`
  function
- an entity name looks like a built-in one, such as `emails` or `credit-card`,
  even with a `detect` function

`redact` returns the redacted string even when it could not be restored
reliably. With the default replacements it never holds a detected value; a
custom `replace` must keep sensitive plaintext out of what it returns.
`unredact` throws instead of restoring when it could not restore the original
text reliably:

- one replacement stands for different values, for example a custom `replace`
  that returns `[email]` for every email address
- the candidate already contains a replacement that `redact` would produce

Each call numbers its placeholders from `#0`; they do not identify which call
created them. Two calls that redact different emails can both produce
`<Redacted email #0>`. Applying one call's `unredact` to the other call's output
silently inserts the wrong email. `unredact` cannot detect this mix-up.

For a chat conversation, redact the whole text sent to the model in one call
and use only that call's `unredact` on its reply. If you redact turns
separately, keep each redacted turn with its own `unredact`. Do not apply one
turn's `unredact` to a combined conversation or reply containing placeholders
from other turns.

If you must restore a reply containing placeholders from multiple calls, give
**every** call a distinct namespace with a custom `replace` function. Return
a non-empty replacement for every detected entity; falling back to the default
`#0` placeholders can recreate the collision. For example, use a random call
ID and a counter in each replacement:

```ts
const message = "Contact me at john@example.com";
const callId = crypto.randomUUID();
let next = 0;
const [redacted, unredact] = await redact(message, {
  replace: (entity) => `<redacted:${callId}:${entity}:${next++}>`,
});
```

Keep each call's `unredact` with its call ID, and apply it only to text that
uses that call's replacements. A replacement must also be absent from the
original input; otherwise `unredact` throws.

To keep custom replacements reversible, make each one unique to its value and
unlikely to appear in the text already, for example by including a counter:
`<email 1>`, `<email 2>`. The same value may share a replacement. An empty
replacement deletes the value: `unredact` cannot restore it.

## License

[Apache License, Version 2.0][apache-license] © [Arcjet Labs, Inc.][arcjet]

[apache-license]: http://www.apache.org/licenses/LICENSE-2.0
[api-arcjet-sensitive-info-type]: #arcjetsensitiveinfotype
[api-redact-options]: #redactoptions
[api-redact]: #redactcandidate-options
[arcjet]: https://arcjet.com
[github-arcjet-analyze-wasm-what]: https://github.com/arcjet/arcjet-js/tree/main/analyze-wasm#what-is-this
[github-arcjet-redact-wasm]: https://github.com/arcjet/arcjet-js/tree/main/redact-wasm
[redact-ref]: https://docs.arcjet.com/redact/reference
[typescript]: https://www.typescriptlang.org/
