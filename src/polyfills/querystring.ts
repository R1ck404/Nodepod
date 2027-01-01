// Querystring parse/stringify/escape/unescape

import { nodeError } from "../helpers/argument-errors.js";
import { Buffer } from "./buffer.js";

export type ParsedQuery = Record<string, string | string[]>;

const PERCENT_BYTE = /%([0-9A-Fa-f]{2})/;
const PERCENT_BYTES = new RegExp(PERCENT_BYTE, "g");

/** The bytes of the text, with %XX as one byte; an invalid % is left alone. */
export function unescapeBuffer(text: string, decodeSpaces?: boolean): Buffer {
  const spaced = decodeSpaces ? text.replaceAll("+", " ") : text;
  return Buffer.from(
    spaced.replace(PERCENT_BYTES, (_found, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    "latin1",
  );
}

export function unescape(text: string, decodeSpaces?: boolean): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return unescapeBuffer(text, decodeSpaces).toString();
  }
}

/** Duplicate keys become an array of their values. */
export function parse(
  input: string,
  pairSep?: string | null,
  kvSep?: string | null,
  options?: { maxKeys?: number; decodeURIComponent?: (text: string) => string } | null,
): ParsedQuery {
  const output: ParsedQuery = Object.create(null);
  if (typeof input !== "string" || input === "") return output;
  const equals = String(kvSep || "=");
  const maxKeys = typeof options?.maxKeys === "number" ? options.maxKeys : 1000;
  const custom = typeof options?.decodeURIComponent === "function" ? options.decodeURIComponent : null;

  const decode = (raw: string): string => {
    const text = raw.replaceAll("+", custom ? "%20" : " ");
    if (text === "" || (!custom && !PERCENT_BYTE.test(text))) return text;
    try {
      return (custom ?? unescape)(text);
    } catch {
      return unescape(text, true);
    }
  };

  const pairs = input.split(String(pairSep || "&"), maxKeys > 0 ? maxKeys : undefined);
  for (const pair of pairs) {
    if (pair === "") continue;
    const at = pair.indexOf(equals);
    const key = decode(at === -1 ? pair : pair.slice(0, at));
    const value = at === -1 ? "" : decode(pair.slice(at + equals.length));
    const earlier = output[key];
    if (earlier === undefined) output[key] = value;
    else if (Array.isArray(earlier)) earlier.push(value);
    else output[key] = [earlier, value];
  }
  return output;
}

// Node only serializes primitive values. In particular, an undefined own
// property is an empty value, not an omitted key. Loader option round-trips
// rely on the distinction between an absent option and an empty one.
function stringifyPrimitive(value: unknown): string {
  switch (typeof value) {
    case "string": return value;
    case "boolean": return value ? "true" : "false";
    case "bigint": return String(value);
    case "number": return Number.isFinite(value) ? String(value) : "";
    default: return "";
  }
}

export function escape(value: unknown): string {
  const text = typeof value === "object" ? String(value) : `${value as string}`;
  try {
    return encodeURIComponent(text);
  } catch {
    throw nodeError(URIError, "ERR_INVALID_URI", "URI malformed");
  }
}

export function stringify(
  obj: unknown,
  pairSep?: string | null,
  kvSep?: string | null,
  options?: { encodeURIComponent?: (text: string) => string } | null,
): string {
  if (obj === null || typeof obj !== "object") return "";
  const encode = typeof options?.encodeURIComponent === "function" ? options.encodeURIComponent : escape;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const start = encode(key) + (kvSep || "=");
    for (const item of Array.isArray(value) ? value : [value]) parts.push(start + encode(stringifyPrimitive(item)));
  }
  return parts.join(pairSep || "&");
}

// Node.js compatibility aliases
export const encode = stringify;
export const decode = parse;

export default {
  parse,
  stringify,
  escape,
  unescape,
  unescapeBuffer,
  encode,
  decode,
};
