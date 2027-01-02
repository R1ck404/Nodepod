// Signatures with any kind of key.

import { hashToNumber, signEdwards, type Signature, signOnCurve, verifyEdwards, verifyOnCurve } from "./curves.js";
import { encodeDer, integer, readDer, TAG } from "./der.js";
import { type Digest, digestOf, findDigest } from "./digests.js";
import { opensslError, unsupportedKeyType, unsupportedPadding } from "./errors.js";
import type { AsymmetricKey, DsaKey, EcKey, RsaKey } from "./key-data.js";
import { bitLength, inverse, power, randomBelow, toBytes, toNumber } from "./numbers.js";
import { signPkcs1, signPss, verifyPkcs1, verifyPss } from "./rsa.js";

export const PADDING = { pkcs1: 1, none: 3, oaep: 4, x931: 5, pss: 6 } as const;

export interface SignatureOptions {
  padding?: number;
  saltLength?: number;
  /** Two numbers of a fixed length, instead of in DER. */
  isP1363?: boolean;
}

const invalidDigest = (): Error => opensslError("1C80007A", "provider", "invalid digest");
const digestNotAllowed = (): Error => opensslError("1C8000AE", "provider", "digest not allowed");

/* ------------------------------------------------------------------ */
/*  RSA                                                                */
/* ------------------------------------------------------------------ */

interface RsaSettings {
  isPss: boolean;
  maskDigest: Digest;
  saltLength: number;
}

/** OpenSSL's: `auto` takes any length when verifying, and `digestAtMost` is what it does by itself. */
const SALT = { digest: -1, auto: -2, maximum: -3, digestAtMost: -4 };

/** What to use with a key, or an error if it can't be used that way. */
function rsaSettings(key: RsaKey, digest: Digest, { padding, saltLength }: SignatureOptions, isSigning: boolean): RsaSettings {
  const { limits } = key;
  const mode = padding ?? (key.type === "rsa-pss" ? PADDING.pss : PADDING.pkcs1);
  if (key.type === "rsa-pss" && mode !== PADDING.pss) throw unsupportedPadding();
  if (mode === PADDING.none) throw opensslError("1C8000A8", "provider", "invalid padding mode");
  if (mode === PADDING.x931) throw opensslError("1C8000AA", "provider", "invalid x931 digest");
  if (mode !== PADDING.pkcs1 && mode !== PADDING.pss) throw unsupportedPadding();
  if (digest.isXof || digest.name.startsWith("blake")) throw digestNotAllowed();
  if (saltLength !== undefined && saltLength < SALT.digestAtMost) {
    throw opensslError("1C800070", "provider", "invalid salt length");
  }
  if (!limits) return { isPss: mode === PADDING.pss, maskDigest: digest, saltLength: saltLength ?? SALT.digestAtMost };
  const length = saltLength ?? limits.saltLength;
  if (isSigning && (length === SALT.auto || length === SALT.digestAtMost)) throw opensslError("1C800070", "provider", "invalid salt length");
  if (isSigning && length >= 0 && length < limits.saltLength) {
    throw opensslError("1C8000AC", "provider", "pss saltlen too small");
  }
  if (digest.name !== limits.digest.name) throw digestNotAllowed();
  return { isPss: true, maskDigest: limits.maskDigest, saltLength: length };
}

/** How long the longest salt is. */
const roomForSalt = (key: RsaKey, digest: Digest): number =>
  Math.ceil((bitLength(key.public.n) - 1) / 8) - digest.size - 2;

function signRsa(key: RsaKey, digest: Digest, hash: Uint8Array, options: SignatureOptions): Uint8Array {
  const { isPss, maskDigest, saltLength } = rsaSettings(key, digest, options, true);
  if (!isPss) return signPkcs1(key.private!, digest, hash);
  const room = roomForSalt(key, digest);
  const lengths: Record<number, number> = {
    [SALT.digest]: digest.size,
    [SALT.auto]: room,
    [SALT.maximum]: room,
    [SALT.digestAtMost]: Math.min(room, digest.size),
  };
  return signPss(key.private!, digest, maskDigest, hash, lengths[saltLength] ?? saltLength);
}

function verifyRsa(key: RsaKey, digest: Digest, hash: Uint8Array, signature: Uint8Array, options: SignatureOptions): boolean {
  const { isPss, maskDigest, saltLength } = rsaSettings(key, digest, options, false);
  if (!isPss) return verifyPkcs1(key.public, digest, hash, signature);
  const length =
    saltLength === SALT.digest ? digest.size : saltLength === SALT.maximum ? roomForSalt(key, digest) : saltLength;
  return verifyPss(key.public, digest, maskDigest, hash, signature, length);
}

/* ------------------------------------------------------------------ */
/*  DSA and ECDSA: two numbers                                         */
/* ------------------------------------------------------------------ */

const orderSize = (order: bigint): number => Math.ceil(bitLength(order) / 8);

export const encodeSignature = ([r, s]: Signature): Uint8Array => encodeDer(TAG.sequence, integer(r), integer(s));

/** Only if it's written in the one way that it should be. */
export function decodeSignature(bytes: Uint8Array): Signature | undefined {
  try {
    const numbers = readDer(bytes).expect(TAG.sequence).items.map((item) => item.number);
    const again = encodeSignature(numbers as Signature);
    const isSame = numbers.length === 2 && again.length === bytes.length && again.every((byte, i) => byte === bytes[i]);
    return isSame ? (numbers as Signature) : undefined;
  } catch {
    return undefined;
  }
}

function write([r, s]: Signature, order: bigint, isP1363 = false): Uint8Array {
  if (!isP1363) return encodeSignature([r, s]);
  const size = orderSize(order);
  return toBytes((r << BigInt(8 * size)) | s, 2 * size);
}

function read(bytes: Uint8Array, order: bigint, isP1363 = false): Signature | undefined {
  if (!isP1363) return decodeSignature(bytes);
  const size = orderSize(order);
  if (bytes.length !== 2 * size) return undefined;
  return [toNumber(bytes.subarray(0, size)), toNumber(bytes.subarray(size))];
}

function signDsa({ public: { p, q, g }, private: x }: DsaKey, hash: Uint8Array): Signature {
  const z = hashToNumber(hash, q);
  while (true) {
    const k = randomBelow(q);
    const r = power(g, k, p) % q;
    const s = (inverse(k, q)! * (z + x! * r)) % q;
    if (r !== 0n && s !== 0n) return [r, s];
  }
}

function verifyDsa({ public: { p, q, g, y } }: DsaKey, hash: Uint8Array, [r, s]: Signature): boolean {
  if (r <= 0n || r >= q || s <= 0n || s >= q) return false;
  const w = inverse(s, q)!;
  const a = power(g, (hashToNumber(hash, q) * w) % q, p);
  const b = power(y, (r * w) % q, p);
  return ((a * b) % p) % q === r;
}

const orderOf = (key: EcKey | DsaKey): bigint => (key.type === "ec" ? key.curve.order : key.public.q);

/* ------------------------------------------------------------------ */
/*  Any key                                                            */
/* ------------------------------------------------------------------ */

export function signHash(key: AsymmetricKey, digest: Digest, hash: Uint8Array, options: SignatureOptions = {}): Uint8Array {
  if (key.type === "rsa" || key.type === "rsa-pss") return signRsa(key, digest, hash, options);
  if (key.type !== "ec" && key.type !== "dsa") throw unsupportedKeyType();
  if (digest.isXof) throw invalidDigest();
  const signature = key.type === "ec" ? signOnCurve(key.curve, hash, key.private!) : signDsa(key, hash);
  return write(signature, orderOf(key), options.isP1363);
}

export function verifyHash(
  key: AsymmetricKey,
  digest: Digest,
  hash: Uint8Array,
  signature: Uint8Array,
  options: SignatureOptions = {},
): boolean {
  if (key.type === "rsa" || key.type === "rsa-pss") return verifyRsa(key, digest, hash, signature, options);
  if (key.type !== "ec" && key.type !== "dsa") throw unsupportedKeyType();
  if (digest.isXof) throw invalidDigest();
  const numbers = read(signature, orderOf(key), options.isP1363);
  if (!numbers) return false;
  return key.type === "ec" ? verifyOnCurve(key.curve, hash, numbers, key.public) : verifyDsa(key, hash, numbers);
}

/** Of these the whole message is signed, not its digest. */
export const signsMessages = (key: AsymmetricKey): boolean => key.type === "ed25519" || key.type === "ed448";

/** Without a digest it's the usual one for the key. */
export function signMessage(key: AsymmetricKey, digest: Digest | undefined, message: Uint8Array, options: SignatureOptions): Uint8Array {
  if (key.type === "ed25519" || key.type === "ed448") {
    if (digest) throw invalidDigest();
    return signEdwards(key.type, message, key.private!);
  }
  const used = digest ?? findDigest("sha256")!;
  return signHash(key, used, digestOf(used, message), options);
}

export function verifyMessage(
  key: AsymmetricKey,
  digest: Digest | undefined,
  message: Uint8Array,
  signature: Uint8Array,
  options: SignatureOptions,
): boolean {
  if (key.type === "ed25519" || key.type === "ed448") {
    if (digest) throw invalidDigest();
    return verifyEdwards(key.type, message, signature, key.public);
  }
  const used = digest ?? findDigest("sha256")!;
  return verifyHash(key, used, digestOf(used, message), signature, options);
}
