// Chunked to avoid blowing the call stack on large buffers
const SEGMENT_SIZE = 0x8000;

// Uint8Array.prototype.toBase64 / Uint8Array.fromBase64 (native, no
// intermediate binary string). Vite base64-encodes an inline sourcemap into
// every module it serves, so this is on the dev-server hot path.
interface Base64Options {
  alphabet?: "base64" | "base64url";
  omitPadding?: boolean;
}
const { toBase64: nativeToBase64, toHex: nativeToHex } = Uint8Array.prototype as {
  toBase64?: (options?: Base64Options) => string;
  toHex?: () => string;
};
const nativeFromBase64 = (Uint8Array as { fromBase64?: (s: string, options?: Base64Options) => Uint8Array<ArrayBuffer> }).fromBase64;

function bytesToBinaryString(data: Uint8Array): string {
  if (data.length <= SEGMENT_SIZE) {
    return String.fromCharCode.apply(null, data as unknown as number[]);
  }
  const segments: string[] = [];
  for (let offset = 0; offset < data.length; offset += SEGMENT_SIZE) {
    segments.push(
      String.fromCharCode.apply(null, data.subarray(offset, offset + SEGMENT_SIZE) as unknown as number[]),
    );
  }
  return segments.join('');
}

export function bytesToBase64(data: Uint8Array): string {
  if (nativeToBase64) {
    try {
      return nativeToBase64.call(data);
    } catch {
      /* e.g. a view the native method rejects: use the portable path */
    }
  }
  return btoa(bytesToBinaryString(data));
}

/** With "-" and "_", and nothing to fill it up. */
export function bytesToBase64url(data: Uint8Array): string {
  if (nativeToBase64) {
    try {
      return nativeToBase64.call(data, { alphabet: "base64url", omitPadding: true });
    } catch {
      /* as above */
    }
  }
  return bytesToBase64(data).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const BASE64_VALUES = new Int8Array(256).fill(-1);
[..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].forEach((char, i) => {
  BASE64_VALUES[char.charCodeAt(0)] = i;
});
BASE64_VALUES["-".charCodeAt(0)] = 62;
BASE64_VALUES["_".charCodeAt(0)] = 63;

/**
 * As Node decodes it, which never fails: either alphabet will do, other
 * characters are skipped and the first "=" is the end.
 */
export function decodeBase64(text: string, isUrl = false): Uint8Array<ArrayBuffer> {
  if (nativeFromBase64) {
    try {
      return nativeFromBase64(text, { alphabet: isUrl ? "base64url" : "base64" });
    } catch {
      /* not quite base64 */
    }
  }
  const bytes = new Uint8Array(Math.ceil((text.length * 3) / 4));
  let count = 0;
  let i = 0;
  // (four proper characters at a time)
  for (const last = text.length - 4; i <= last; i += 4) {
    const three =
      (BASE64_VALUES[text.charCodeAt(i) & 0xff] << 18) |
      (BASE64_VALUES[text.charCodeAt(i + 1) & 0xff] << 12) |
      (BASE64_VALUES[text.charCodeAt(i + 2) & 0xff] << 6) |
      BASE64_VALUES[text.charCodeAt(i + 3) & 0xff];
    if (three < 0) break;
    bytes[count++] = three >>> 16;
    bytes[count++] = three >>> 8;
    bytes[count++] = three;
  }
  let bits = 0;
  let value = 0;
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i) & 0xff;
    if (code === 0x3d) break;
    const six = BASE64_VALUES[code];
    if (six < 0) continue;
    value = (value << 6) | six;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[count++] = value >>> bits;
    }
  }
  return bytes.subarray(0, count);
}

export function base64ToBytes(encoded: string): Uint8Array {
  if (nativeFromBase64) {
    try {
      return nativeFromBase64(encoded);
    } catch {
      /* atob below reports invalid input the way it always has */
    }
  }
  const raw = atob(encoded);
  const result = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    result[i] = raw.charCodeAt(i);
  }
  return result;
}

const HEX_DIGITS = Uint8Array.from("0123456789abcdef", (digit) => digit.charCodeAt(0));
const asciiDecoder = new TextDecoder();

export function bytesToHex(data: Uint8Array): string {
  if (nativeToHex) {
    try {
      return nativeToHex.call(data);
    } catch {
      /* as above */
    }
  }
  const digits = new Uint8Array(data.length * 2);
  for (let i = 0; i < data.length; i++) {
    digits[i * 2] = HEX_DIGITS[data[i] >> 4];
    digits[i * 2 + 1] = HEX_DIGITS[data[i] & 15];
  }
  return asciiDecoder.decode(digits);
}

function isAscii(data: Uint8Array): boolean {
  for (let i = 0; i < data.length; i++) if (data[i] > 0x7f) return false;
  return true;
}

/** Most browsers don't decode shared memory, or write text to it. */
export const isShared = (bytes: Uint8Array): boolean =>
  typeof SharedArrayBuffer !== "undefined" && bytes.buffer instanceof SharedArrayBuffer;

export function bytesToLatin1(data: Uint8Array): string {
  // (ASCII is the same in UTF-8, which the browser decodes a lot quicker)
  if (data.length > SHORT_ASCII_MAX && !isShared(data) && isAscii(data)) return asciiDecoder.decode(data);
  return bytesToBinaryString(data);
}

// A native TextDecoder call costs more than decoding an identifier-sized
// string in JS, and parsers decode one per name (Rollup: every string in
// its AST). Short all-ASCII input is the same in UTF-8 as in ASCII.
const SHORT_ASCII_MAX = 64;

const fromCharCode = String.fromCharCode;

/** The string for short all-ASCII bytes, or null (use a TextDecoder). */
export function decodeShortAscii(data: Uint8Array): string | null {
  const n = data.length;
  if (n > SHORT_ASCII_MAX) return null;
  for (let i = 0; i < n; i++) {
    if (data[i]! > 0x7f) return null;
  }
  // one call builds the string flat (per-char += made a rope that is
  // flattened again when hashed as a key)
  return fromCharCode.apply(null, data as unknown as number[]);
}
