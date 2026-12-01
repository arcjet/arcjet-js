import type { ArcjetSensitiveInfoType } from "arcjet";

/**
 * A detected span of sensitive info, with character offsets into the scanned
 * value and the {@linkcode ArcjetSensitiveInfoType} it was identified as.
 */
export interface DetectedSpan {
  /**
   * Start index (inclusive) into the scanned value.
   */
  start: number;
  /**
   * End index (exclusive) into the scanned value.
   */
  end: number;
  /**
   * Identified type.
   */
  type: ArcjetSensitiveInfoType;
}

/**
 * A deterministic recognizer: given the full text, return the spans it matched.
 *
 * Recognizers must be pure and synchronous so they stay cheap relative to model
 * inference.
 */
export type Recognizer = (value: string) => DetectedSpan[];

/**
 * Validate a candidate card number with the Luhn checksum.
 *
 * @param digits
 *   String of digits (separators already removed).
 * @returns
 *   Whether the checksum is valid.
 */
function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  // Callers only pass strings of digits (the recognizer regex guarantees it).
  for (let i = digits.length - 1; i >= 0; i--) {
    let value = digits.charCodeAt(i) - 48;
    if (double) {
      value *= 2;
      if (value > 9) {
        value -= 9;
      }
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Run a regular expression globally and map each match to a {@linkcode DetectedSpan}.
 *
 * @param value
 *   Text to scan.
 * @param pattern
 *   Global regular expression.
 * @param type
 *   Type to assign matched spans.
 * @returns
 *   Matched spans.
 */
function matchAll(value: string, pattern: RegExp, type: ArcjetSensitiveInfoType): DetectedSpan[] {
  const spans: DetectedSpan[] = [];
  for (const match of value.matchAll(pattern)) {
    if (typeof match.index === "number") {
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        type,
      });
    }
  }
  return spans;
}

// Patterns are created once at module load so repeated detection is cheap.
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>"')]+/gi;
const IPV4 = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
// Full IPv6 (eight groups) or any of the `::` zero-compression forms. The
// alternatives all require either eight groups or a `::`, so ordinary
// colon-separated text such as a clock time (`12:34:56`) does not match. Bounded
// by non-hex/non-colon so we don't match inside a longer token.
const IPV6 =
  /(?<![:.\w])(?:(?:[A-Fa-f0-9]{1,4}:){7}[A-Fa-f0-9]{1,4}|(?:[A-Fa-f0-9]{1,4}:){1,7}:|(?:[A-Fa-f0-9]{1,4}:){1,6}:[A-Fa-f0-9]{1,4}|(?:[A-Fa-f0-9]{1,4}:){1,5}(?::[A-Fa-f0-9]{1,4}){1,2}|(?:[A-Fa-f0-9]{1,4}:){1,4}(?::[A-Fa-f0-9]{1,4}){1,3}|(?:[A-Fa-f0-9]{1,4}:){1,3}(?::[A-Fa-f0-9]{1,4}){1,4}|(?:[A-Fa-f0-9]{1,4}:){1,2}(?::[A-Fa-f0-9]{1,4}){1,5}|[A-Fa-f0-9]{1,4}:(?::[A-Fa-f0-9]{1,4}){1,6}|:(?::[A-Fa-f0-9]{1,4}){1,7})(?![:.\w])/g;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const BANK_ACCOUNT = /\b(?:bank\s+account|account\s+number)\s*(?::|#|is)\s*(\d{6,17})\b/gi;
const ROUTING_NUMBER = /\b(?:ABA\s+)?routing\s+(?:number|no\.?)\s*(?::|#|is)\s*(\d{9})\b/gi;
const SECONDARY_ADDRESS =
  /\b(?:apartment|apt\.?|suite|ste\.?|unit)(?:\s*#\s*|\s+)[A-Za-z]{0,3}-?\d[A-Za-z0-9-]{0,10}\b/gi;
const STATE_NAMES = new Set([
  "alabama",
  "alaska",
  "arizona",
  "arkansas",
  "california",
  "colorado",
  "connecticut",
  "delaware",
  "florida",
  "georgia",
  "hawaii",
  "idaho",
  "illinois",
  "indiana",
  "iowa",
  "kansas",
  "kentucky",
  "louisiana",
  "maine",
  "maryland",
  "massachusetts",
  "michigan",
  "minnesota",
  "mississippi",
  "missouri",
  "montana",
  "nebraska",
  "nevada",
  "new hampshire",
  "new jersey",
  "new mexico",
  "new york",
  "north carolina",
  "north dakota",
  "ohio",
  "oklahoma",
  "oregon",
  "pennsylvania",
  "rhode island",
  "south carolina",
  "south dakota",
  "tennessee",
  "texas",
  "utah",
  "vermont",
  "virginia",
  "washington",
  "west virginia",
  "wisconsin",
  "wyoming",
]);
const STATE = /\b(?:mailing|shipping|billing|home)?\s*state\s*:\s*([A-Za-z]+(?:\s+[A-Za-z]+)?)\b/gi;
// Phone numbers: optional country/area code then 7+ digits with separators.
const PHONE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]?\d{2,4}){2,4}/g;
// Candidate card numbers: 13–19 digits, optionally split by spaces or dashes.
const CREDIT_CARD = /\b\d(?:[ -]?\d){12,18}\b/g;

/**
 * Email address recognizer.
 */
export const emailRecognizer: Recognizer = (value) => matchAll(value, EMAIL, "EMAIL");

/**
 * URL recognizer.
 */
export const urlRecognizer: Recognizer = (value) => matchAll(value, URL, "URL");

/**
 * IPv4 and IPv6 address recognizer.
 */
export const ipAddressRecognizer: Recognizer = (value) => [
  ...matchAll(value, IPV4, "IP_ADDRESS"),
  ...matchAll(value, IPV6, "IP_ADDRESS"),
];

/**
 * US Social Security Number recognizer (dashed form).
 */
export const ssnRecognizer: Recognizer = (value) => matchAll(value, SSN, "SSN");

function labelledValues(
  value: string,
  pattern: RegExp,
  type: ArcjetSensitiveInfoType,
  valid: (candidate: string) => boolean,
): DetectedSpan[] {
  const spans: DetectedSpan[] = [];
  for (const match of value.matchAll(pattern)) {
    const candidate = match[1];
    if (candidate && match.index !== undefined && valid(candidate)) {
      const start = match.index + match[0].lastIndexOf(candidate);
      spans.push({ start, end: start + candidate.length, type });
    }
  }
  return spans;
}

/** Contextual candidate: the label supplies the type, the shape supplies the span. */
export const bankAccountRecognizer: Recognizer = (value) =>
  labelledValues(value, BANK_ACCOUNT, "BANK_ACCOUNT", () => true);

function abaChecksum(candidate: string): boolean {
  if (/^0+$/.test(candidate)) return false;
  const digit = (index: number) => candidate.charCodeAt(index) - 48;
  return (
    (3 * (digit(0) + digit(3) + digit(6)) +
      7 * (digit(1) + digit(4) + digit(7)) +
      digit(2) +
      digit(5) +
      digit(8)) %
      10 ===
    0
  );
}

export const routingNumberRecognizer: Recognizer = (value) =>
  labelledValues(value, ROUTING_NUMBER, "ROUTING_NUMBER", abaChecksum);

export const secondaryAddressRecognizer: Recognizer = (value) =>
  matchAll(value, SECONDARY_ADDRESS, "SECONDARY_ADDRESS");

export const stateRecognizer: Recognizer = (value) => {
  const spans: DetectedSpan[] = [];
  for (const match of value.matchAll(STATE)) {
    const candidate = match[1];
    if (!candidate || match.index === undefined) continue;
    const normalized = candidate.replace(/\s+/g, " ").toLowerCase();
    const state = STATE_NAMES.has(normalized) ? candidate : candidate.split(/\s+/)[0];
    if (!STATE_NAMES.has(state.replace(/\s+/g, " ").toLowerCase())) continue;
    const start = match.index + match[0].lastIndexOf(candidate);
    spans.push({ start, end: start + state.length, type: "STATE" });
  }
  return spans;
};

/**
 * Phone number recognizer. Requires at least seven digits to reduce matches on
 * unrelated numbers.
 */
export const phoneRecognizer: Recognizer = (value) =>
  matchAll(value, PHONE, "PHONE_NUMBER").filter((span) => {
    const digits = value.slice(span.start, span.end).replace(/\D/g, "");
    return digits.length >= 7 && digits.length <= 15;
  });

/**
 * Credit/debit card recognizer, validated with the Luhn checksum.
 *
 * @deprecated
 *   The backend detects card numbers with Arcjet's own card detection, the
 *   same definition the default backend and the server use, so this
 *   recognizer is no longer in {@linkcode defaultRecognizers}.
 */
export const creditCardRecognizer: Recognizer = (value) =>
  matchAll(value, CREDIT_CARD, "CREDIT_CARD_NUMBER").filter((span) => {
    const digits = value.slice(span.start, span.end).replace(/[ -]/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhn(digits);
  });

/**
 * The default set of deterministic recognizers, mirroring Rampart's
 * deterministic redaction layer. Structured, validatable types are handled here
 * rather than by the model, which is more reliable for them.
 *
 * Phone numbers are intentionally left to the NER model because their digit
 * shape overlaps with bank accounts, routing numbers, and other identifiers.
 * A pattern cannot validate which semantic type the digits represent.
 */
export const defaultRecognizers: ReadonlyArray<Recognizer> = [
  ssnRecognizer,
  emailRecognizer,
  urlRecognizer,
  ipAddressRecognizer,
  bankAccountRecognizer,
  routingNumberRecognizer,
  secondaryAddressRecognizer,
  stateRecognizer,
];

/**
 * Run a list of recognizers over `value` and collect every span they match.
 *
 * @param value
 *   Text to scan.
 * @param recognizers
 *   Recognizers to run (default: {@linkcode defaultRecognizers}).
 * @returns
 *   All matched spans, in recognizer order.
 */
export function runRecognizers(
  value: string,
  recognizers: ReadonlyArray<Recognizer> = defaultRecognizers,
): DetectedSpan[] {
  const spans: DetectedSpan[] = [];
  for (const recognizer of recognizers) {
    spans.push(...recognizer(value));
  }
  return spans;
}
