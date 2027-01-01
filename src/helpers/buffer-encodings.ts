// The encodings of Buffer: from text to bytes and back. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { bytesToBase64, bytesToBase64url, bytesToHex, bytesToLatin1, decodeBase64, decodeShortAscii, isShared } from "./byte-encoding.js";

export interface Encoding {
  name: string;
  /** How many bytes `text` takes; for base64 and hex, at most. */
  byteLength(text: string): number;
  /** In memory of their own. */
  encode(text: string): Uint8Array<ArrayBuffer>;
  /** Writes what fits in `length` bytes, without half characters, and gives how many those were. */
  write(bytes: Uint8Array, text: string, offset: number, length: number): number;
  decode(bytes: Uint8Array): string;
}

const encoder = new TextEncoder();
// (a byte order mark is a character like the others)
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

// Counting a string's UTF-8 bytes needn't allocate them: encodeInto() a
// reused buffer (servers take the byteLength of every response body)
const LENGTH_SCRATCH_MAX = 1024 * 1024;
let lengthScratch: Uint8Array | null = null;

const utf8: Encoding = {
  name: "utf8",
  byteLength(text) {
    const worst = text.length * 3;
    if (worst > LENGTH_SCRATCH_MAX) return encoder.encode(text).length;
    if (!lengthScratch || lengthScratch.length < worst) lengthScratch = new Uint8Array(Math.max(worst, 16 * 1024));
    return encoder.encodeInto(text, lengthScratch).written;
  },
  encode: (text) => encoder.encode(text) as Uint8Array<ArrayBuffer>,
  write(bytes, text, offset, length) {
    const target = new Uint8Array(bytes.buffer, bytes.byteOffset + offset, Math.min(length, bytes.length - offset));
    if (!isShared(bytes)) return encoder.encodeInto(text, target).written;
    const copy = new Uint8Array(target.length);
    const { written } = encoder.encodeInto(text, copy);
    target.set(copy.subarray(0, written));
    return written;
  },
  decode(bytes) {
    const short = decodeShortAscii(bytes);
    if (short !== null) return short;
    // (napi-rs and WASI have views of shared memory)
    return decoder.decode(isShared(bytes) ? new Uint8Array(bytes) : bytes);
  },
};

/** What is encoded in one go goes where there is room for it. */
function put(bytes: Uint8Array, encoded: Uint8Array, offset: number, length: number): number {
  const count = Math.min(encoded.length, length, bytes.length - offset);
  bytes.set(count < encoded.length ? encoded.subarray(0, count) : encoded, offset);
  return count;
}

/** An encoding of which the writing says it all. */
function written(
  name: string,
  byteLength: (text: string) => number,
  write: Encoding["write"],
  decode: Encoding["decode"],
): Encoding {
  return {
    name,
    byteLength,
    encode(text) {
      const bytes = new Uint8Array(byteLength(text));
      const count = write(bytes, text, 0, bytes.length);
      return count < bytes.length ? bytes.subarray(0, count) : bytes;
    },
    write,
    decode,
  };
}

function writeLatin1(bytes: Uint8Array, text: string, offset: number, length: number): number {
  const count = Math.min(text.length, length, bytes.length - offset);
  for (let i = 0; i < count; i++) bytes[offset + i] = text.charCodeAt(i);
  return count;
}

const latin1 = written("latin1", (text) => text.length, writeLatin1, bytesToLatin1);

const ascii = written("ascii", (text) => text.length, writeLatin1, (bytes) => {
  const plain = new Uint8Array(bytes);
  for (let i = 0; i < plain.length; i++) plain[i] &= 0x7f;
  return bytesToLatin1(plain);
});

const utf16le = written(
  "utf16le",
  (text) => text.length * 2,
  (bytes, text, offset, length) => {
    const count = Math.min(text.length, Math.min(length, bytes.length - offset) >>> 1);
    for (let i = 0; i < count; i++) {
      const code = text.charCodeAt(i);
      bytes[offset + i * 2] = code;
      bytes[offset + i * 2 + 1] = code >>> 8;
    }
    return count * 2;
  },
  (bytes) => {
    let text = "";
    const codes: number[] = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      codes.push(bytes[i] | (bytes[i + 1] << 8));
      if (codes.length === 0x4000) text += String.fromCharCode(...codes.splice(0));
    }
    return text + String.fromCharCode(...codes);
  },
);

const HEX_VALUES = new Int8Array(128).fill(-1);
for (let i = 0; i < 16; i++) {
  const digit = i.toString(16);
  HEX_VALUES[digit.charCodeAt(0)] = HEX_VALUES[digit.toUpperCase().charCodeAt(0)] = i;
}

const hex = written(
  "hex",
  (text) => text.length >>> 1,
  (bytes, text, offset, length) => {
    const count = Math.min(text.length >>> 1, length, bytes.length - offset);
    for (let i = 0; i < count; i++) {
      const first = text.charCodeAt(i * 2);
      const second = text.charCodeAt(i * 2 + 1);
      const value = (first | second) < 128 ? (HEX_VALUES[first] << 4) | HEX_VALUES[second] : -1;
      if (value < 0) return i;
      bytes[offset + i] = value;
    }
    return count;
  },
  bytesToHex,
);

const base64 = (name: string, isUrl: boolean, decode: Encoding["decode"]): Encoding => ({
  name,
  byteLength(text) {
    let { length } = text;
    if (text.charCodeAt(length - 1) === 0x3d) length--;
    if (length > 1 && text.charCodeAt(length - 1) === 0x3d) length--;
    return Math.floor((length * 3) / 4);
  },
  encode: (text) => decodeBase64(text, isUrl),
  write: (bytes, text, offset, length) => put(bytes, decodeBase64(text, isUrl), offset, length),
  decode,
});

const ENCODINGS = new Map<unknown, Encoding>(
  Object.entries({
    utf8,
    "utf-8": utf8,
    ucs2: utf16le,
    "ucs-2": utf16le,
    utf16le,
    "utf-16le": utf16le,
    latin1,
    binary: latin1,
    ascii,
    base64: base64("base64", false, bytesToBase64),
    base64url: base64("base64url", true, bytesToBase64url),
    hex,
  }),
);

export { utf8, utf16le };

/** By any of its names, or undefined. */
export function encodingOf(name: unknown): Encoding | undefined {
  return ENCODINGS.get(name) ?? ENCODINGS.get(`${name as string}`.toLowerCase());
}
