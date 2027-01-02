// RSA: the operation itself, and the paddings of PKCS#1.

import { createMac, type Digest, digestOf } from "./digests.js";
import { opensslError, tooLargeForKey } from "./errors.js";
import { encodeOid, sequence, NULL, octets } from "./der.js";
import { bitLength, inverse, makePrime, power, randomBytes, toBytes, toNumber } from "./numbers.js";

export interface RsaPublic {
  n: bigint;
  e: bigint;
}

export interface RsaPrivate extends RsaPublic {
  d: bigint;
  p: bigint;
  q: bigint;
  dp: bigint;
  dq: bigint;
  qi: bigint;
}

/** How many bytes a signature or an encrypted message has. */
export const sizeOf = (key: RsaPublic): number => Math.ceil(bitLength(key.n) / 8);

const requireRoom = (room: number): void => {
  if (room < 0) throw tooLargeForKey();
};

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

const isSame = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

export function applyPublic(key: RsaPublic, message: Uint8Array): Uint8Array {
  const value = toNumber(message);
  if (value >= key.n) throw opensslError("02000084", "rsa", "data too large for modulus");
  return toBytes(power(value, key.e, key.n), sizeOf(key));
}

export function applyPrivate(key: RsaPrivate, message: Uint8Array): Uint8Array {
  const value = toNumber(message);
  if (value >= key.n) throw opensslError("02000084", "rsa", "data too large for modulus");
  // (by the Chinese remainder theorem: four times as fast)
  const a = power(value, key.dp, key.p);
  const b = power(value, key.dq, key.q);
  const h = (((key.qi * (a - b)) % key.p) + key.p) % key.p;
  return toBytes(b + h * key.q, sizeOf(key));
}

/* ------------------------------------------------------------------ */
/*  Padding for signatures                                             */
/* ------------------------------------------------------------------ */

/** PKCS#1 v1.5: 00 01 ff … ff 00, and then the message. */
export function padForSigning(key: RsaPublic, message: Uint8Array): Uint8Array {
  const room = sizeOf(key) - message.length - 11;
  requireRoom(room);
  return concat([0, 1] as never, new Uint8Array(room + 8).fill(0xff), [0] as never, message);
}

export function unpadSigned(padded: Uint8Array): Uint8Array {
  const end = padded.indexOf(0, 2);
  const isPadded = padded[0] === 0 && padded[1] === 1 && end >= 10 && padded.subarray(2, end).every((byte) => byte === 0xff);
  if (!isPadded) throw opensslError("0200008A", "rsa", "invalid padding");
  return padded.slice(end + 1);
}

/** The digest with its name, as PKCS#1 v1.5 signs it. */
const digestInfo = (digest: Digest, hash: Uint8Array): Uint8Array =>
  sequence(sequence(encodeOid(digest.oid), NULL), octets(hash));

export function signPkcs1(key: RsaPrivate, digest: Digest | null, hash: Uint8Array): Uint8Array {
  const message = digest ? digestInfo(digest, hash) : hash;
  if (message.length > sizeOf(key) - 11) {
    throw digest ? opensslError("02000070", "rsa", "digest too big for rsa key") : tooLargeForKey();
  }
  return applyPrivate(key, padForSigning(key, message));
}

export function verifyPkcs1(key: RsaPublic, digest: Digest | null, hash: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== sizeOf(key) || toNumber(signature) >= key.n) return false;
  const message = digest ? digestInfo(digest, hash) : hash;
  if (message.length > sizeOf(key) - 11) return false;
  return isSame(applyPublic(key, signature), padForSigning(key, message));
}

/** MGF1: a mask of any length from a seed. */
function makeMask(digest: Digest, seed: Uint8Array, length: number): Uint8Array {
  const mask = new Uint8Array(Math.ceil(length / digest.size) * digest.size);
  for (let i = 0; i * digest.size < length; i++) {
    mask.set(digestOf(digest, seed, new Uint8Array([i >>> 24, i >>> 16, i >>> 8, i])), i * digest.size);
  }
  return mask.subarray(0, length);
}

function applyMask(data: Uint8Array, mask: Uint8Array): void {
  for (let i = 0; i < data.length; i++) data[i] ^= mask[i];
}

export function signPss(key: RsaPrivate, digest: Digest, maskDigest: Digest, hash: Uint8Array, saltLength: number): Uint8Array {
  const bits = bitLength(key.n) - 1;
  const length = Math.ceil(bits / 8);
  const room = length - digest.size - 2;
  if (room < 0 || saltLength > room) throw tooLargeForKey();
  const salt = randomBytes(saltLength);
  const seed = digestOf(digest, new Uint8Array(8), hash, salt);
  const block = concat(new Uint8Array(room - saltLength), [1] as never, salt);
  applyMask(block, makeMask(maskDigest, seed, block.length));
  block[0] &= 0xff >> (8 * length - bits);
  return applyPrivate(key, concat(block, seed, [0xbc] as never));
}

/** With a negative `saltLength` any length is right. */
export function verifyPss(
  key: RsaPublic,
  digest: Digest,
  maskDigest: Digest,
  hash: Uint8Array,
  signature: Uint8Array,
  saltLength: number,
): boolean {
  if (signature.length !== sizeOf(key) || toNumber(signature) >= key.n) return false;
  const bits = bitLength(key.n) - 1;
  const length = Math.ceil(bits / 8);
  const message = applyPublic(key, signature).subarray(-length);
  const blockLength = length - digest.size - 1;
  if (blockLength < 1 || message[length - 1] !== 0xbc || message[0] & ~(0xff >> (8 * length - bits))) return false;
  const block = message.slice(0, blockLength);
  const seed = message.subarray(blockLength, length - 1);
  applyMask(block, makeMask(maskDigest, seed, blockLength));
  block[0] &= 0xff >> (8 * length - bits);
  const start = block.findIndex((byte) => byte !== 0);
  if (start === -1 || block[start] !== 1) return false;
  const salt = block.subarray(start + 1);
  if (saltLength >= 0 && salt.length !== saltLength) return false;
  return isSame(digestOf(digest, new Uint8Array(8), hash, salt), seed);
}

/* ------------------------------------------------------------------ */
/*  Padding for messages                                               */
/* ------------------------------------------------------------------ */

/** PKCS#1 v1.5: 00 02, random bytes that aren't 0, 00, and then the message. */
export function encryptPkcs1(key: RsaPublic, message: Uint8Array): Uint8Array {
  const room = sizeOf(key) - message.length - 11;
  requireRoom(room);
  const filling = randomBytes(room + 8);
  for (let i = 0; i < filling.length; i++) while (filling[i] === 0) filling[i] = randomBytes(1)[0];
  return applyPublic(key, concat([0, 2] as never, filling, [0] as never, message));
}

/**
 * When the padding is wrong, OpenSSL doesn't say so, as that would help
 * somebody who tries messages: it gives other bytes, always the same for a
 * message.
 */
export function decryptPkcs1(key: RsaPrivate, digest: Digest, message: Uint8Array): Uint8Array {
  const size = sizeOf(key);
  const padded = applyPrivate(key, message);
  const end = padded.indexOf(0, 2);
  if (padded[0] === 0 && padded[1] === 2 && end >= 10) return padded.slice(end + 1);

  const mac = (secret: Uint8Array, ...parts: Uint8Array[]): Uint8Array => {
    const running = createMac(digest, secret);
    for (const part of parts) running.update(part);
    return running.digest();
  };
  const secret = mac(digestOf(digest, toBytes(key.d, size)), message);
  const expand = (label: string, length: number): Uint8Array => {
    const bits = new Uint8Array([length >> 5, length << 3]);
    const blocks: Uint8Array[] = [];
    for (let i = 0; i * 32 < length; i++) {
      blocks.push(mac(secret, new Uint8Array([i >> 8, i]), new TextEncoder().encode(label), bits));
    }
    return concat(...blocks).subarray(0, length);
  };
  const lengths = expand("length", 256);
  const most = size - 11;
  const mask = (1 << bitLength(BigInt(most + 1))) - 1;
  let length = 0;
  for (let i = 0; i < 256; i += 2) {
    const candidate = ((lengths[i] << 8) | lengths[i + 1]) & mask;
    if (candidate <= most) length = candidate;
  }
  return expand("message", size).slice(size - length);
}

const badOaep = (): Error => opensslError("02000079", "rsa", "oaep decoding error");

export function encryptOaep(key: RsaPublic, digest: Digest, maskDigest: Digest, label: Uint8Array, message: Uint8Array): Uint8Array {
  const length = sizeOf(key);
  const room = length - message.length - 2 * digest.size - 2;
  requireRoom(room);
  const block = concat(digestOf(digest, label), new Uint8Array(room), [1] as never, message);
  const seed = randomBytes(digest.size);
  applyMask(block, makeMask(maskDigest, seed, block.length));
  applyMask(seed, makeMask(maskDigest, block, seed.length));
  return applyPublic(key, concat([0] as never, seed, block));
}

export function decryptOaep(key: RsaPrivate, digest: Digest, maskDigest: Digest, label: Uint8Array, message: Uint8Array): Uint8Array {
  const length = sizeOf(key);
  if (length < 2 * digest.size + 2 || message.length > length) throw badOaep();
  const padded = applyPrivate(key, message);
  const seed = padded.slice(1, digest.size + 1);
  const block = padded.slice(digest.size + 1);
  applyMask(seed, makeMask(maskDigest, block, seed.length));
  applyMask(block, makeMask(maskDigest, seed, block.length));
  const end = block.findIndex((byte, i) => i >= digest.size && byte !== 0);
  const isRight = padded[0] === 0 && block[end] === 1 && isSame(digestOf(digest, label), block.subarray(0, digest.size));
  if (!isRight) throw badOaep();
  return block.slice(end + 1);
}

/* ------------------------------------------------------------------ */
/*  New keys                                                           */
/* ------------------------------------------------------------------ */

export function completeKey(n: bigint, e: bigint, d: bigint, p: bigint, q: bigint): RsaPrivate {
  return { n, e, d, p, q, dp: d % (p - 1n), dq: d % (q - 1n), qi: inverse(q, p) ?? 0n };
}

export function generateRsa(bits: number, e: bigint): RsaPrivate {
  if (bits < 512) throw new Error("error:1C8000AB:Provider routines::key size too small");
  if (e === 0n) throw new Error("Key generation job failed");
  if (e < 3n || (e & 1n) === 0n) throw new Error("error:020000B2:rsa routines::pub exponent out of range");
  while (true) {
    const p = makePrime(Math.ceil(bits / 2), { isHigh: true });
    const q = makePrime(Math.floor(bits / 2), { isHigh: true });
    if (p === q || bitLength(p * q) !== bits) continue;
    const [high, low] = p > q ? [p, q] : [q, p];
    const common = gcd(high - 1n, low - 1n);
    const d = inverse(e, ((high - 1n) * (low - 1n)) / common);
    if (d !== undefined) return completeKey(high * low, e, d, high, low);
  }
}

function gcd(a: bigint, b: bigint): bigint {
  while (b) [a, b] = [b, a % b];
  return a;
}
