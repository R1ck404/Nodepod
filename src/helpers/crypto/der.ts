// DER, the encoding of keys and certificates, and PEM, its form as text.

import { bytesToBase64, decodeBase64 } from "../byte-encoding.js";
import { opensslError } from "./errors.js";
import { toBytes, toNumber } from "./numbers.js";

export const TAG = {
  boolean: 0x01,
  integer: 0x02,
  bits: 0x03,
  octets: 0x04,
  null: 0x05,
  oid: 0x06,
  utf8: 0x0c,
  numeric: 0x12,
  printable: 0x13,
  teletex: 0x14,
  ia5: 0x16,
  utcTime: 0x17,
  time: 0x18,
  universal: 0x1c,
  bmp: 0x1e,
  sequence: 0x30,
  set: 0x31,
} as const;

/* ------------------------------------------------------------------ */
/*  Reading                                                            */
/* ------------------------------------------------------------------ */

const wrongTag = (): Error => opensslError("068000A8", "asn1", "wrong tag");
const tooShort = (): Error => opensslError("0680009B", "asn1", "too long");

/** One value: what it contains, and all of its bytes. */
export class Der {
  constructor(
    readonly tag: number,
    readonly content: Uint8Array,
    readonly whole: Uint8Array,
  ) {}

  /** The values inside a sequence, a set or another value that holds some. */
  get items(): Der[] {
    const items: Der[] = [];
    for (let at = 0; at < this.content.length; ) {
      const item = readDer(this.content.subarray(at));
      items.push(item);
      at += item.whole.length;
    }
    return items;
  }

  expect(tag: number): this {
    if (this.tag !== tag) throw wrongTag();
    return this;
  }

  /** With the tag it would have outside of something that gives it another one. */
  as(tag: number): Der {
    return new Der(tag, this.content, this.whole);
  }

  get number(): bigint {
    return toNumber(this.expect(TAG.integer).content);
  }

  /** (a sequence of bits is always whole bytes here) */
  get bits(): Uint8Array {
    return this.expect(TAG.bits).content.subarray(1);
  }

  get bytes(): Uint8Array {
    return this.expect(TAG.octets).content;
  }

  get oid(): string {
    const bytes = this.expect(TAG.oid).content;
    const parts: bigint[] = [];
    let value = 0n;
    for (const byte of bytes) {
      value = (value << 7n) | BigInt(byte & 0x7f);
      if (byte & 0x80) continue;
      if (parts.length > 0) parts.push(value);
      else {
        const first = value < 80n ? value / 40n : 2n;
        parts.push(first, value - first * 40n);
      }
      value = 0n;
    }
    return parts.join(".");
  }
}

/** The first value in `bytes`; there can be more after it. */
export function readDer(bytes: Uint8Array): Der {
  if (bytes.length < 2) throw tooShort();
  let start = 2;
  let length = bytes[1];
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || bytes.length < 2 + count) throw tooShort();
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[start++];
  }
  if (start + length > bytes.length) throw tooShort();
  return new Der(bytes[0], bytes.subarray(start, start + length), bytes.subarray(0, start + length));
}

/** The items of the sequence that `bytes` are. */
export const readSequence = (bytes: Uint8Array): Der[] => readDer(bytes).expect(TAG.sequence).items;

/* ------------------------------------------------------------------ */
/*  Writing                                                            */
/* ------------------------------------------------------------------ */

export function encodeDer(tag: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const size = length < 0x80 ? [length] : [...toBytes(BigInt(length))];
  if (length >= 0x80) size.unshift(0x80 | size.length);
  const whole = new Uint8Array(1 + size.length + length);
  whole[0] = tag;
  whole.set(size, 1);
  let at = 1 + size.length;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

export const sequence = (...items: Uint8Array[]): Uint8Array<ArrayBuffer> => encodeDer(TAG.sequence, ...items);
export const octets = (bytes: Uint8Array): Uint8Array => encodeDer(TAG.octets, bytes);
export const bits = (bytes: Uint8Array): Uint8Array => encodeDer(TAG.bits, new Uint8Array(1), bytes);
export const NULL = new Uint8Array([TAG.null, 0]);

/** (a number that starts with a 1 bit would be a negative one) */
export function integer(value: bigint | number): Uint8Array {
  const bytes = toBytes(BigInt(value));
  return bytes[0] & 0x80 ? encodeDer(TAG.integer, new Uint8Array(1), bytes) : encodeDer(TAG.integer, bytes);
}

/** A part with a number of its own, `[0]`, around other values. */
export const tagged = (number: number, ...items: Uint8Array[]): Uint8Array => encodeDer(0xa0 | number, ...items);

export function encodeOid(oid: string): Uint8Array {
  const [first, second, ...rest] = oid.split(".").map(Number);
  const bytes: number[] = [];
  for (const part of [first * 40 + second, ...rest]) {
    const start = bytes.length;
    let left = part;
    do {
      bytes.splice(start, 0, (left % 128) | (bytes.length > start ? 0x80 : 0));
      left = Math.floor(left / 128);
    } while (left > 0);
  }
  return encodeDer(TAG.oid, new Uint8Array(bytes));
}

/* ------------------------------------------------------------------ */
/*  PEM                                                                */
/* ------------------------------------------------------------------ */

export interface Pem {
  label: string;
  /** "DEK-Info" and "Proc-Type", of keys that are encrypted the old way. */
  headers: Record<string, string>;
  bytes: Uint8Array;
}

const PEM = /-----BEGIN ([^\n-]+)-----[ \t]*\r?\n([\s\S]*?)-----END \1-----/g;

/** What text has in PEM form; what is before, between and after is ignored. */
export function readPems(text: string): Pem[] {
  const found: Pem[] = [];
  for (const [, label, body] of text.matchAll(PEM)) {
    const headers: Record<string, string> = {};
    let content = body;
    if (body.includes(":")) {
      const end = /\r?\n[ \t]*\r?\n/.exec(body);
      if (!end) continue;
      for (const line of body.slice(0, end.index).split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon > 0) headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
      }
      content = body.slice(end.index);
    }
    const base64 = content.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) continue;
    found.push({ label, headers, bytes: decodeBase64(base64) });
  }
  return found;
}

export function writePem(label: string, bytes: Uint8Array, headers: Record<string, string> = {}): string {
  const lines = bytesToBase64(bytes).match(/.{1,64}/g) ?? [];
  const names = Object.entries(headers).map(([name, value]) => `${name}: ${value}\n`);
  return `-----BEGIN ${label}-----\n${names.join("")}${names.length ? "\n" : ""}${lines.join("\n")}\n-----END ${label}-----\n`;
}
