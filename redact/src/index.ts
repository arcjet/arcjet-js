import { initializeWasm } from "@arcjet/redact-wasm";
import type {
  RedactedSensitiveInfoEntity as RedactedSensitiveInfoEntityWasm,
  RedactSensitiveInfoConfig,
  SensitiveInfoEntity,
} from "@arcjet/redact-wasm";

/**
 * Types of standard sensitive information that can be detected.
 *
 * @deprecated
 *   `@arcjet/redact` is no longer maintained and will not receive fixes.
 */
export type ArcjetSensitiveInfoType = Exclude<SensitiveInfoEntity["tag"], "custom">;

/**
 * Options for the `redact` function.
 *
 * @template DetectedEntities
 *   Custom entity names that are returned from `detect` and optionally listed in `entities`.
 * @template ListedEntities
 *   Entity names that can be listed in the `entities` option.
 *
 * @deprecated
 *   `@arcjet/redact` is no longer maintained and will not receive fixes.
 */
export type RedactOptions<
  DetectedEntities extends string | undefined = undefined,
  ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
> = {
  /**
   * Entities to redact.
   */
  entities?: ReadonlyArray<
    // Note that `DetectedEntities` is included here, even though it is also in `ListedEntities`,
    // so that strings *flow* into that.
    ListedEntities | Exclude<DetectedEntities, undefined>
  >;
  /**
   * Size of tokens to consider.
   */
  contextWindowSize?: number;
  /**
   * Custom detection function to identify sensitive information.
   *
   * @template DetectedEntities
   *   Custom entity names that are returned from `detect` and optionally listed in `entities`.
   * @template ListedEntities
   *   Entity names that can be listed in the `entities` option.
   * @param tokens
   *   Tokens.
   * @returns
   *   One entry per token, in the same order: the entity name, or `undefined`
   *   when the token is not sensitive.
   */
  detect?: (tokens: string[]) => ReadonlyArray<DetectedEntities | undefined>;
  /**
   * Custom replace function to redact sensitive information.
   *
   * @template DetectedEntities
   *   Custom entity names that are returned from `detect` and optionally listed in `entities`.
   * @template ListedEntities
   *   Entity names that can be listed in the `entities` option.
   * @param entity
   *   Entity to redact.
   * @param plaintext
   *   The plaintext string to redact.
   * @returns
   *   Redacted string or nothing.
   */
  replace?: (entity: ListedEntities, plaintext: string) => string | undefined;
};

/** Built-in entity names. */
const builtInEntities: ReadonlySet<string> = new Set([
  "credit-card-number",
  "email",
  "ip-address",
  "phone-number",
]);

/**
 * An entity name compared for lookalikes: compatibility forms folded (so a
 * full-width name matches its ASCII form), lower case, and only letters and
 * digits. Letters and digits in any script count, so a name with a non-ASCII
 * suffix is its own name.
 *
 * @param value
 *   Entity name.
 * @returns
 *   Comparable form.
 */
function normalizeEntityName(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * The built-in name that `name` most likely meant, when `name` is not built in
 * but looks like one: equal once case and punctuation are ignored, or, for
 * names of five or more letters and digits, a prefix of a built-in or one edit
 * (an insertion, deletion, substitution or swap of neighbours) away from one.
 *
 * @param name
 *   Listed entity name.
 * @param builtIns
 *   Built-in entity names.
 * @returns
 *   The built-in name, or `undefined`.
 */
function lookalikeBuiltIn(name: string, builtIns: Iterable<string>): string | undefined {
  const wanted = normalizeEntityName(name);
  for (const builtIn of builtIns) {
    if (builtIn === name) return undefined;
  }
  for (const builtIn of builtIns) {
    const candidate = normalizeEntityName(builtIn);
    if (candidate === wanted) return builtIn;
    if (
      Array.from(wanted).length >= 5 &&
      (candidate.startsWith(wanted) || withinOneEdit(Array.from(wanted), Array.from(candidate)))
    ) {
      return builtIn;
    }
  }
  return undefined;
}

function same(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((c, k) => c === y[k]);
}

/**
 * Whether `a` and `b`, as code points, differ by at most one insertion,
 * deletion, substitution or swap of neighbouring characters.
 */
function withinOneEdit(a: readonly string[], b: readonly string[]): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    return (
      same(a.slice(i + 1), b.slice(i + 1)) ||
      (a[i] === b[i + 1] && a[i + 1] === b[i] && same(a.slice(i + 2), b.slice(i + 2)))
    );
  }
  return a.length > b.length ? same(a.slice(i + 1), b.slice(i)) : same(a.slice(i), b.slice(i + 1));
}

/**
 * Turn an entity name into a `SensitiveInfoEntity`.
 *
 * See also `protocolSensitiveInfoEntitiesToAnalyze` in `arcjet/index.ts`.
 *
 * @param entity
 *   Entity name.
 * @returns
 *   Entity object.
 */
function userEntitiesToWasm(entity: unknown): SensitiveInfoEntity {
  if (typeof entity !== "string") {
    throw new Error("redaction entities must be strings");
  }

  if (
    entity === "credit-card-number" ||
    entity === "email" ||
    entity === "ip-address" ||
    entity === "phone-number"
  ) {
    return { tag: entity };
  }

  return { tag: "custom", val: entity };
}

/**
 * Turn a `SensitiveInfoEntity` object into its name.
 *
 * See also `analyzeSensitiveInfoEntitiesToString` in `arcjet/index.ts`.
 *
 * @param entity
 *   Entity object.
 * @returns
 *   Entity name.
 */
function wasmEntitiesToString(entity: SensitiveInfoEntity): string {
  if (
    entity.tag === "credit-card-number" ||
    entity.tag === "email" ||
    entity.tag === "ip-address" ||
    entity.tag === "phone-number"
  ) {
    return entity.tag;
  }

  return entity.val;
}

/**
 * Number of bytes a code point occupies in UTF-8.
 *
 * @param codePoint
 *   Code point.
 * @returns
 *   Byte length.
 */
function utf8Length(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  // A lone surrogate has no UTF-8 encoding; it reaches Wasm as U+FFFD, which is
  // also three bytes, so the arithmetic stays aligned either way.
  if (codePoint < 0x10000) return 3;
  return 4;
}

/**
 * Resolve the UTF-8 byte offsets reported by Wasm to UTF-16 code unit indices.
 *
 * The detector counts bytes; `String.prototype.substring` counts UTF-16 code
 * units. The two coincide for ASCII, so applying one as the other looks correct
 * until the text contains a multi-byte character *before* an entity — at which
 * point every replacement lands short by the number of excess bytes and part of
 * the entity survives in the "redacted" output.
 *
 * An offset that falls inside a character is snapped outward — starts back to
 * the beginning of that character, ends on to the end of it — so a span always
 * covers at least the bytes the detector reported. Over-redacting is the safe
 * direction here; under-redacting is the bug.
 *
 * @param text
 *   Text the offsets refer to.
 * @param redactions
 *   Detected entities, carrying byte offsets.
 * @returns
 *   Spans in UTF-16 code unit indices, parallel to `redactions`.
 */
function resolveByteOffsets(
  text: string,
  redactions: ReadonlyArray<RedactedSensitiveInfoEntity>,
): Array<{ start: number; end: number }> {
  const wanted = new Set<number>();
  for (const redaction of redactions) {
    wanted.add(redaction.start);
    wanted.add(redaction.end);
  }

  // Walk the string once, in ascending byte order, recording the code unit
  // index each requested byte offset corresponds to.
  const ascending = Array.from(wanted).sort((a, b) => a - b);
  const floors = new Map<number, number>();
  const ceilings = new Map<number, number>();
  let cursor = 0;
  let byteOffset = 0;
  let stringIndex = 0;

  while (cursor < ascending.length && ascending[cursor] <= 0) {
    floors.set(ascending[cursor], 0);
    ceilings.set(ascending[cursor], 0);
    cursor++;
  }

  for (const character of text) {
    if (cursor >= ascending.length) break;

    const nextByteOffset = byteOffset + utf8Length(character.codePointAt(0)!);
    const nextStringIndex = stringIndex + character.length;

    while (cursor < ascending.length && ascending[cursor] <= nextByteOffset) {
      const offset = ascending[cursor];
      const onBoundary = offset === nextByteOffset;
      floors.set(offset, onBoundary ? nextStringIndex : stringIndex);
      ceilings.set(offset, nextStringIndex);
      cursor++;
    }

    byteOffset = nextByteOffset;
    stringIndex = nextStringIndex;
  }

  // Anything past the end of the text clamps to the end.
  while (cursor < ascending.length) {
    floors.set(ascending[cursor], text.length);
    ceilings.set(ascending[cursor], text.length);
    cursor++;
  }

  return redactions.map((redaction) => {
    const start = floors.get(redaction.start) ?? 0;
    const end = ceilings.get(redaction.end) ?? text.length;
    return { start, end: Math.max(start, end) };
  });
}

/* c8 ignore start */
// Coverage is ignored on these no-op functions because they are never executed
// due to the `skipCustomDetect` and `skipCustomReplace` options.
function noOpDetect(_tokens: string[]): Array<SensitiveInfoEntity | undefined> {
  return [];
}
function noOpReplace(_input: SensitiveInfoEntity, _plaintext: string): string | undefined {
  return undefined;
}
/* c8 ignore stop */

interface RedactedSensitiveInfoEntity extends Omit<
  RedactedSensitiveInfoEntityWasm,
  "identifiedType"
> {
  identifiedType: string;
}

function getWasmOptions<
  DetectedEntities extends string | undefined = undefined,
  ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
>(options?: RedactOptions<DetectedEntities, ListedEntities>): RedactSensitiveInfoConfig {
  if (typeof options === "object" && options !== null) {
    const entities = options.entities;

    if (entities !== undefined) {
      if (!Array.isArray(entities)) {
        throw new Error("entities must be an array");
      }

      if (entities.length < 1) {
        throw new Error("no entities configured for redaction");
      }

      // A name that looks like a built-in entity is almost always a typo for
      // it, and a custom `detect` function would never report it.
      for (const entity of entities) {
        if (typeof entity !== "string") continue;
        const meant = lookalikeBuiltIn(entity, builtInEntities);
        if (typeof meant !== "undefined") {
          throw new Error(
            `"${entity}" looks like the built-in entity "${meant}"; use "${meant}", ` +
              `or give a custom entity a name that is not close to a built-in one`,
          );
        }
      }

      // Without a custom `detect` function, nothing can identify a name that
      // is not built in, so reject it rather than silently redacting nothing.
      if (typeof options.detect !== "function") {
        const unknown = entities.filter(
          (entity: unknown) => typeof entity === "string" && !builtInEntities.has(entity),
        );
        if (unknown.length > 0) {
          const list = unknown.map((entity: unknown) => `"${String(entity)}"`).join(", ");
          throw new Error(
            `${list} ${unknown.length === 1 ? "is not a built-in entity" : "are not built-in entities"}; ` +
              `use one of "credit-card-number", "email", "ip-address" or "phone-number", ` +
              `or provide a custom \`detect\` function`,
          );
        }
      }
    }

    // `entities` is an optional field but not allowed to be `undefined`.
    return entities
      ? {
          entities: entities.map(userEntitiesToWasm),
          contextWindowSize: options.contextWindowSize || 1,
          skipCustomDetect: typeof options.detect !== "function",
          skipCustomRedact: typeof options.replace !== "function",
        }
      : {
          contextWindowSize: options.contextWindowSize || 1,
          skipCustomDetect: typeof options.detect !== "function",
          skipCustomRedact: typeof options.replace !== "function",
        };
  } else {
    return {
      contextWindowSize: 1,
      skipCustomDetect: true,
      skipCustomRedact: true,
    };
  }
}

async function callRedactWasm<
  DetectedEntities extends string | undefined = undefined,
  ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
>(
  candidate: string,
  options?: RedactOptions<DetectedEntities, ListedEntities>,
): Promise<RedactedSensitiveInfoEntity[]> {
  let convertedDetect = noOpDetect;
  if (typeof options?.detect === "function") {
    const detect = options.detect;
    // Keep one result per token: an `undefined` slot means "not sensitive"
    // for that token, and dropping it would move every later result onto the
    // wrong token.
    convertedDetect = (tokens: string[]) => {
      return detect(tokens).map((e) =>
        typeof e === "undefined" ? undefined : userEntitiesToWasm(e),
      );
    };
  }

  let convertedReplace = noOpReplace;
  if (typeof options?.replace === "function") {
    const replace = options.replace;
    convertedReplace = (identifiedType: SensitiveInfoEntity, plaintext: string) => {
      return replace(
        // @ts-expect-error because we know this is coming from Wasm
        wasmEntitiesToString(identifiedType),
        plaintext,
      );
    };
  }

  const wasm = await initializeWasm(convertedDetect, convertedReplace);

  if (typeof wasm !== "undefined") {
    const config = getWasmOptions(options);

    return wasm.redact(candidate, config).map((e) => {
      return {
        ...e,
        identifiedType: wasmEntitiesToString(e.identifiedType),
      };
    });
  } else {
    throw new Error("redact failed to run because Wasm is not supported in this environment");
  }
}

type Unredact = (input: string) => string;

/**
 * Redact sensitive info.
 *
 * @template DetectedEntities
 *   Custom entity names that are returned from `detect` and optionally listed in `entities`.
 * @template ListedEntities
 *   Entity names that can be listed in the `entities` option.
 * @param candidate
 *   Value to redact.
 * @param options
 *   Configuration.
 * @returns
 *   Promise to a tuple with the redacted string and a function to unredact it.
 *
 * @deprecated
 *   `@arcjet/redact` is no longer maintained and will not receive fixes.
 */
export async function redact<
  const DetectedEntities extends string | undefined = undefined,
  const ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
>(
  candidate: string,
  options?: RedactOptions<DetectedEntities, ListedEntities>,
): Promise<[string, Unredact]> {
  const redactions = await callRedactWasm(candidate, options);

  // Wasm reports UTF-8 byte offsets; `substring` indexes UTF-16 code units.
  // Resolve one to the other before splicing, or any multi-byte character
  // before an entity shifts the cut and leaves part of the entity behind.
  const spans = resolveByteOffsets(candidate, redactions);

  // Build the output in text order, recording where each non-empty
  // replacement lands. An empty one deletes its value: it cannot be found
  // again, so it is not recorded.
  let output = "";
  let cursor = 0;
  const inserted: Array<{ start: number; end: number }> = [];
  for (const [index, redaction] of redactions.entries()) {
    output += candidate.substring(cursor, spans[index].start);
    if (redaction.redacted !== "") {
      inserted.push({ start: output.length, end: output.length + redaction.redacted.length });
    }
    output += redaction.redacted;
    cursor = spans[index].end;
  }
  output += candidate.substring(cursor);

  // The redacted text is returned whatever follows: it never holds a
  // detected value. What follows decides only whether `unredact` can restore
  // it reliably; when it cannot, `unredact` throws instead of restoring
  // something the text never held.
  let notReversible: string | undefined;

  // The original for each replacement text. A replacement must stand for one
  // original, or unredact could restore the wrong value.
  const originals = new Map<string, string>();
  for (const redaction of redactions) {
    if (redaction.redacted === "") continue;
    const existing = originals.get(redaction.redacted);
    if (typeof existing !== "undefined" && existing !== redaction.original) {
      notReversible =
        "one replacement stands for different values; make each `replace` result unique to its value";
      break;
    }
    originals.set(redaction.redacted, redaction.original);
  }

  const matcher = new ReplacementMatcher(originals.keys());

  // Unredact finds replacements in one pass, so it must find exactly the
  // replacements made here, one to one and where they were made. Text that
  // already held a replacement would be "restored" to something it never was.
  if (typeof notReversible === "undefined") {
    const found = matcher.find(output);
    const exact =
      found.length === inserted.length &&
      found.every(
        (match, index) =>
          inserted[index].start === match.start &&
          inserted[index].end === match.start + match.text.length,
      );
    if (!exact) {
      notReversible =
        "the text already contains a replacement it would produce; use a custom `replace` function";
    }
  }

  function unredact(input: string): string {
    if (typeof notReversible !== "undefined") {
      throw new Error(`unredact cannot restore this text: ${notReversible}`);
    }
    let result = "";
    let cursor = 0;
    // Replaced text is never searched again, so a replacement that contains
    // its original, or another replacement, cannot loop.
    for (const match of matcher.find(input)) {
      result += input.substring(cursor, match.start) + originals.get(match.text);
      cursor = match.start + match.text.length;
    }
    return result + input.substring(cursor);
  }

  return [output, unredact];
}

interface AutomatonNode {
  next: Map<number, number>;
  /** Node for the longest proper suffix that is also in the automaton. */
  fail: number;
  /** Length of the longest text that is a suffix of this node's string. */
  longest: number;
  depth: number;
}

/**
 * Finds replacement texts in a string in time linear in its length, however
 * long or many the texts are.
 *
 * It is an Aho-Corasick automaton over the reversed texts, by UTF-16 code
 * unit. Scanning the string backwards through it gives, at each position, the
 * longest text that starts there; a forward pass then takes the leftmost and
 * longest one and resumes after it.
 */
class ReplacementMatcher {
  #nodes: AutomatonNode[] = [{ next: new Map(), fail: 0, longest: 0, depth: 0 }];

  /**
   * @param texts
   *   Replacement texts. Empty texts are ignored.
   */
  constructor(texts: Iterable<string>) {
    const nodes = this.#nodes;
    for (const text of texts) {
      if (text === "") continue;
      let node = 0;
      for (let index = text.length - 1; index >= 0; index--) {
        const unit = text.charCodeAt(index);
        let child = nodes[node].next.get(unit);
        if (typeof child === "undefined") {
          child = nodes.length;
          nodes.push({ next: new Map(), fail: 0, longest: 0, depth: nodes[node].depth + 1 });
          nodes[node].next.set(unit, child);
        }
        node = child;
      }
      nodes[node].longest = nodes[node].depth;
    }
    // Breadth first, so a node's failure target is final before its children.
    const queue = [...nodes[0].next.values()];
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head];
      for (const [unit, child] of nodes[node].next) {
        let fail = nodes[node].fail;
        while (fail !== 0 && !nodes[fail].next.has(unit)) fail = nodes[fail].fail;
        const target = nodes[fail].next.get(unit);
        if (typeof target !== "undefined" && target !== child) nodes[child].fail = target;
        if (nodes[child].longest === 0) {
          nodes[child].longest = nodes[nodes[child].fail].longest;
        }
        queue.push(child);
      }
    }
  }

  /**
   * Find every occurrence in `value`, left to right and without overlaps. At
   * each position the longest text wins, so a replacement that contains
   * another is found whole.
   *
   * @param value
   *   Text to search.
   * @returns
   *   Matches in order.
   */
  find(value: string): Array<{ start: number; text: string }> {
    const nodes = this.#nodes;
    const matches: Array<{ start: number; text: string }> = [];
    if (nodes.length === 1 || value === "") return matches;
    // Length of the longest text that starts at each index.
    const longestAt = new Uint32Array(value.length);
    let node = 0;
    for (let index = value.length - 1; index >= 0; index--) {
      const unit = value.charCodeAt(index);
      for (;;) {
        const next = nodes[node].next.get(unit);
        if (typeof next !== "undefined") {
          node = next;
          break;
        }
        if (node === 0) break;
        node = nodes[node].fail;
      }
      longestAt[index] = nodes[node].longest;
    }
    let index = 0;
    while (index < value.length) {
      const length = longestAt[index];
      if (length === 0) {
        index++;
      } else {
        matches.push({ start: index, text: value.slice(index, index + length) });
        index += length;
      }
    }
    return matches;
  }
}
