// Public and private keys, and the forms they're kept in: PKCS#1, PKCS#8,
// SPKI, SEC 1 and JSON Web Keys.

import { bytesToBase64url, decodeBase64 } from "../byte-encoding.js";
import { nativeError } from "../argument-errors.js";
import {
  type Curve,
  curveWithJwkName,
  curveWithOid,
  curveWithParameters,
  explicitParameters,
  FIXED_CURVES,
  type FixedCurve,
  publicKeyOf,
  publicPoint,
  scalarSize,
} from "./curves.js";
import { bits, Der, encodeOid, integer, NULL, octets, readDer, readPems, readSequence, sequence, TAG, tagged, writePem } from "./der.js";
import type { Digest } from "./digests.js";
import { findDigest } from "./digests.js";
import { opensslError, undecodable } from "./errors.js";
import { decryptPem, decryptPkcs8, digestNamed, encryptPem, encryptPkcs8 } from "./key-encryption.js";
import { bitLength, power, toBytes, toNumber } from "./numbers.js";
import type { RsaPrivate, RsaPublic } from "./rsa.js";

/** What signatures with a key of type "rsa-pss" have to use. */
export interface PssLimits {
  digest: Digest;
  maskDigest: Digest;
  saltLength: number;
}

export interface RsaKey {
  type: "rsa" | "rsa-pss";
  public: RsaPublic;
  private?: RsaPrivate;
  limits?: PssLimits;
}

export interface DsaKey {
  type: "dsa";
  public: { p: bigint; q: bigint; g: bigint; y: bigint };
  private?: bigint;
}

export interface DhKey {
  type: "dh";
  /** `q` only in the form of X9.42, and `length` (of a private key, in bits) only in that of PKCS#3. */
  public: { p: bigint; g: bigint; y: bigint; q?: bigint; length?: number };
  private?: bigint;
}

export interface EcKey {
  type: "ec";
  curve: Curve;
  /** Whether it has the numbers of the curve instead of its name. */
  isExplicit: boolean;
  /** An uncompressed point. */
  public: Uint8Array;
  private?: Uint8Array;
}

export interface FixedCurveKey {
  type: FixedCurve;
  public: Uint8Array;
  private?: Uint8Array;
}

export type AsymmetricKey = RsaKey | DsaKey | DhKey | EcKey | FixedCurveKey;

const OID = {
  rsa: "1.2.840.113549.1.1.1",
  pss: "1.2.840.113549.1.1.10",
  mask: "1.2.840.113549.1.1.8",
  dsa: "1.2.840.10040.4.1",
  dh: "1.2.840.113549.1.3.1",
  dhX942: "1.2.840.10046.2.1",
  ec: "1.2.840.10045.2.1",
};

/* ------------------------------------------------------------------ */
/*  Reading                                                            */
/* ------------------------------------------------------------------ */

const wrongTag = (): Error => opensslError("068000A8", "asn1", "wrong tag");

function readRsaPublic(bytes: Uint8Array): RsaPublic {
  const [n, e] = readSequence(bytes);
  return { n: n.number, e: e.number };
}

function readRsaPrivate(bytes: Uint8Array): RsaKey {
  const [, n, e, d, p, q, dp, dq, qi] = readSequence(bytes).map((item) => item.number);
  if (qi === undefined) throw wrongTag();
  const numbers = { n, e, d, p, q, dp, dq, qi };
  return { type: "rsa", public: numbers, private: numbers };
}

export function readPssLimits(parameters: Der | undefined): PssLimits | undefined {
  if (parameters?.tag !== TAG.sequence) return undefined;
  const limits: PssLimits = { digest: findDigest("sha1")!, maskDigest: findDigest("sha1")!, saltLength: 20 };
  for (const { tag, items } of parameters.items) {
    if (tag === 0xa0) limits.digest = digestNamed(items[0]);
    else if (tag === 0xa1) limits.maskDigest = digestNamed(items[0].items[1]);
    else if (tag === 0xa2) limits.saltLength = Number(items[0].number);
  }
  return limits;
}

function readCurve(parameters: Der): { curve: Curve; isExplicit: boolean } {
  const isExplicit = parameters.tag === TAG.sequence;
  let curve: Curve | undefined;
  if (isExplicit) {
    const [, field, coefficients, base, order] = parameters.items;
    const [a, b] = coefficients.items.slice(0, 2).map((item) => toNumber(item.bytes));
    curve = curveWithParameters(field.items[1].number, a, b, order.number, base.bytes);
  } else curve = curveWithOid(parameters.oid);
  if (!curve) throw opensslError("08000081", "ec", "unknown group");
  return { curve, isExplicit };
}

/** An ECPrivateKey; the curve is in front of it if it's in PKCS#8. */
function readEcPrivate(bytes: Uint8Array, known?: { curve: Curve; isExplicit: boolean }): EcKey {
  const [, secret, ...rest] = readSequence(bytes);
  const parameters = rest.find((item) => item.tag === 0xa0);
  const found = known ?? (parameters && readCurve(parameters.items[0]));
  if (!found) throw wrongTag();
  const { curve, isExplicit } = found;
  const scalar = toBytes(toNumber(secret.bytes), scalarSize(curve));
  const point = rest.find((item) => item.tag === 0xa1);
  return {
    type: "ec",
    curve,
    isExplicit,
    public: point ? curve.point(point.items[0].bits).toBytes(false) : publicPoint(curve, scalar),
    private: scalar,
  };
}

const fixedCurveWithOid = (oid: string): FixedCurve | undefined =>
  (Object.keys(FIXED_CURVES) as FixedCurve[]).find((name) => FIXED_CURVES[name].oid === oid);

function readDhParameters(parameters: Der, isX942: boolean): { p: bigint; g: bigint; q?: bigint; length?: number } {
  const [p, g, last] = parameters.items.map((item) => item.number);
  if (isX942) return { p, g, q: last };
  return last === undefined ? { p, g } : { p, g, length: Number(last) };
}

export function readSpki(bytes: Uint8Array): AsymmetricKey {
  const [algorithm, content] = readSequence(bytes);
  const [oid, parameters] = algorithm.items;
  const name = oid.oid;
  const key = content.bits;
  switch (name) {
    case OID.rsa:
      return { type: "rsa", public: readRsaPublic(key) };
    case OID.pss:
      return { type: "rsa-pss", public: readRsaPublic(key), limits: readPssLimits(parameters) };
    case OID.dsa: {
      const [p, q, g] = parameters.items.map((item) => item.number);
      return { type: "dsa", public: { p, q, g, y: readDer(key).number } };
    }
    case OID.dh:
    case OID.dhX942:
      return { type: "dh", public: { ...readDhParameters(parameters, name === OID.dhX942), y: readDer(key).number } };
    case OID.ec: {
      const found = readCurve(parameters);
      return { type: "ec", ...found, public: found.curve.point(key).toBytes(false) };
    }
  }
  const type = fixedCurveWithOid(name);
  if (!type || key.length !== FIXED_CURVES[type].size) throw wrongTag();
  return { type, public: key.slice() };
}

function readPkcs8(bytes: Uint8Array): AsymmetricKey {
  const [, algorithm, content] = readSequence(bytes);
  const [oid, parameters] = algorithm.items;
  const name = oid.oid;
  const key = content.bytes;
  switch (name) {
    case OID.rsa:
      return readRsaPrivate(key);
    case OID.pss:
      return { ...readRsaPrivate(key), type: "rsa-pss", limits: readPssLimits(parameters) };
    case OID.dsa: {
      const [p, q, g] = parameters.items.map((item) => item.number);
      const x = readDer(key).number;
      return { type: "dsa", public: { p, q, g, y: power(g, x, p) }, private: x };
    }
    case OID.dh:
    case OID.dhX942: {
      const group = readDhParameters(parameters, name === OID.dhX942);
      const x = readDer(key).number;
      return { type: "dh", public: { ...group, y: power(group.g, x, group.p) }, private: x };
    }
    case OID.ec:
      return readEcPrivate(key, readCurve(parameters));
  }
  const type = fixedCurveWithOid(name);
  if (!type) throw wrongTag();
  const secret = readDer(key).bytes.slice();
  if (secret.length !== FIXED_CURVES[type].size) throw wrongTag();
  return { type, public: publicKeyOf(type, secret), private: secret };
}

/** That of whom a certificate is for. */
export function publicKeyInCertificate(bytes: Uint8Array): AsymmetricKey {
  const items = readSequence(bytes)[0].items;
  // (the version is in front, if it isn't the first)
  return readSpki(items[items[0].tag === 0xa0 ? 6 : 5].whole);
}

export type Passphrase = Uint8Array | undefined;
export type KeyEncoding = "pkcs1" | "pkcs8" | "spki" | "sec1";

const needsPassphrase = (): Error => {
  const error = opensslError("07880109", "libcrypto", "interrupted or cancelled");
  error.opensslErrorStack = ["error:04800068:PEM routines::bad password read", error.message];
  return error;
};

/** An EncryptedPrivateKeyInfo has two items, and a key that isn't encrypted starts with its version. */
const isEncrypted = ([first, second]: Der[]): boolean => first.tag === TAG.sequence && second.tag === TAG.octets;

/** Whether there is less than its length says. */
function isCutShort(bytes: Uint8Array): boolean {
  try {
    readDer(bytes);
    return false;
  } catch {
    return true;
  }
}

/** Errors of a wrong passphrase stay, all others become one that says that it isn't a key. */
function attempt<T>(read: () => T, failure: () => Error): T {
  try {
    return read();
  } catch (error) {
    const code = (error as { code?: string }).code ?? "";
    throw /BAD_DECRYPT|WRONG_FINAL|INTERRUPTED|PASSPHRASE|_EVP_|_EC_/.test(code) ? error : failure();
  }
}

function readDsaPrivate(bytes: Uint8Array): AsymmetricKey {
  const [, p, q, g, y, x] = readSequence(bytes).map((item) => item.number);
  return { type: "dsa", public: { p, q, g, y }, private: x };
}

function readPrivatePem(text: string, passphrase: Passphrase): AsymmetricKey | undefined {
  for (const { label, headers, bytes } of readPems(text)) {
    const isKey = /^(?:(?:RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY)$/.test(label);
    if (!isKey) continue;
    let key = bytes;
    if (label === "ENCRYPTED PRIVATE KEY" || headers["DEK-Info"]) {
      if (!passphrase) throw needsPassphrase();
      const isOld = label !== "ENCRYPTED PRIVATE KEY";
      key = isOld ? decryptPem(bytes, headers["DEK-Info"], passphrase) : decryptPkcs8(readSequence(bytes), passphrase);
    }
    if (label === "RSA PRIVATE KEY") return readRsaPrivate(key);
    if (label === "EC PRIVATE KEY") return readEcPrivate(key);
    if (label === "DSA PRIVATE KEY") return readDsaPrivate(key);
    return readPkcs8(key);
  }
  return undefined;
}

function readPrivateDer(bytes: Uint8Array, type: KeyEncoding, passphrase: Passphrase): AsymmetricKey {
  const items = readSequence(bytes);
  if (type === "pkcs8") {
    if (!isEncrypted(items)) return readPkcs8(bytes);
    if (!passphrase) throw nativeError(TypeError, "ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key");
    return readPkcs8(decryptPkcs8(items, passphrase));
  }
  // with the others OpenSSL looks for itself which one it is
  if (items[1].tag === TAG.sequence) return readPkcs8(bytes);
  if (items[1].tag === TAG.octets) return readEcPrivate(bytes);
  return items.length === 6 ? readDsaPrivate(bytes) : readRsaPrivate(bytes);
}

const textOf = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes);

/** `type` is only there for a key in DER. */
export function readPrivateKey(data: Uint8Array, type: KeyEncoding | undefined, passphrase: Passphrase): AsymmetricKey {
  if (type) {
    if (data.length === 0) throw new Error("Failed to read private key");
    if (isCutShort(data)) throw opensslError("0680008E", "asn1", "not enough data");
    return attempt(() => readPrivateDer(data, type, passphrase), type === "pkcs8" ? wrongTag : undecodable);
  }
  const key = attempt(() => readPrivatePem(textOf(data), passphrase), undecodable);
  if (!key) throw undecodable();
  return key;
}

/** A private key does, and a public one starts with a large number. */
function startsWithVersion(bytes: Uint8Array): boolean {
  const start = 2 + (bytes[1] & 0x80 ? bytes[1] & 0x7f : 0);
  return bytes[0] === TAG.sequence && bytes[start] === TAG.integer && bytes[start + 1] === 1 && bytes[start + 2] < 2;
}

/** From a public key, a certificate, or the private key that it belongs to. */
export function readPublicKey(data: Uint8Array, type: KeyEncoding | undefined, passphrase: Passphrase): AsymmetricKey {
  if (type) {
    if (type !== "spki" && startsWithVersion(data)) return readPrivateKey(data, type, passphrase);
    return attempt(
      () => (type === "spki" ? readSpki(data) : { type: "rsa", public: readRsaPublic(data) }),
      () => new Error("Failed to read asymmetric key"),
    );
  }
  const text = textOf(data);
  for (const { label, bytes } of readPems(text)) {
    if (label === "PUBLIC KEY") return attempt(() => readSpki(bytes), wrongTag);
    if (label === "RSA PUBLIC KEY") return attempt(() => ({ type: "rsa", public: readRsaPublic(bytes) }), wrongTag);
    if (/^(?:X509 |TRUSTED )?CERTIFICATE$/.test(label)) return attempt(() => publicKeyInCertificate(bytes), wrongTag);
  }
  return readPrivateKey(data, undefined, passphrase);
}

/* ------------------------------------------------------------------ */
/*  Writing                                                            */
/* ------------------------------------------------------------------ */

const digestAlgorithm = (digest: Digest): Uint8Array => sequence(encodeOid(digest.oid), NULL);

/** (what is the default, SHA-1 and 20 bytes, is left out) */
function encodePssLimits({ digest, maskDigest, saltLength }: PssLimits): Uint8Array {
  const parts: Uint8Array[] = [];
  if (digest.name !== "sha1") parts.push(tagged(0, digestAlgorithm(digest)));
  if (maskDigest.name !== "sha1") parts.push(tagged(1, sequence(encodeOid(OID.mask), digestAlgorithm(maskDigest))));
  if (saltLength !== 20) parts.push(tagged(2, integer(saltLength)));
  return sequence(...parts);
}

const encodeCurve = ({ curve, isExplicit }: EcKey): Uint8Array => {
  if (!isExplicit) return encodeOid(curve.oid);
  const { p, a, b, seed, base, order } = explicitParameters(curve);
  return sequence(
    integer(1),
    sequence(encodeOid("1.2.840.10045.1.1"), integer(p)),
    sequence(octets(a), octets(b), ...(seed ? [bits(seed)] : [])),
    octets(base),
    integer(order),
    integer(1),
  );
};

function encodeAlgorithm(key: AsymmetricKey): Uint8Array {
  switch (key.type) {
    case "rsa":
      return sequence(encodeOid(OID.rsa), NULL);
    case "rsa-pss":
      return sequence(encodeOid(OID.pss), ...(key.limits ? [encodePssLimits(key.limits)] : []));
    case "dsa":
      return sequence(encodeOid(OID.dsa), sequence(integer(key.public.p), integer(key.public.q), integer(key.public.g)));
    case "dh": {
      const { p, g, q, length } = key.public;
      if (q !== undefined) return sequence(encodeOid(OID.dhX942), sequence(integer(p), integer(g), integer(q)));
      const parts = [integer(p), integer(g), ...(length ? [integer(length)] : [])];
      return sequence(encodeOid(OID.dh), sequence(...parts));
    }
    case "ec":
      return sequence(encodeOid(OID.ec), encodeCurve(key));
    default:
      return sequence(encodeOid(FIXED_CURVES[key.type].oid));
  }
}

const encodeRsaPublic = ({ n, e }: RsaPublic): Uint8Array => sequence(integer(n), integer(e));
const encodeRsaPrivate = ({ n, e, d, p, q, dp, dq, qi }: RsaPrivate): Uint8Array =>
  sequence(...[0, n, e, d, p, q, dp, dq, qi].map(integer));

function encodePublic(key: AsymmetricKey, type: "pkcs1" | "spki"): Uint8Array {
  if (key.type === "rsa" || key.type === "rsa-pss") {
    const numbers = encodeRsaPublic(key.public);
    return type === "pkcs1" ? numbers : sequence(encodeAlgorithm(key), bits(numbers));
  }
  const content = key.type === "dsa" || key.type === "dh" ? integer(key.public.y) : key.public;
  return sequence(encodeAlgorithm(key), bits(content as Uint8Array));
}

function encodePrivate(key: AsymmetricKey, type: "pkcs1" | "pkcs8" | "sec1"): Uint8Array {
  let content: Uint8Array;
  switch (key.type) {
    case "rsa":
    case "rsa-pss":
      content = encodeRsaPrivate(key.private!);
      break;
    case "dsa":
    case "dh":
      content = integer(key.private!);
      break;
    case "ec": {
      const curve = type === "sec1" ? [tagged(0, encodeCurve(key))] : [];
      content = sequence(integer(1), octets(key.private!), ...curve, tagged(1, bits(key.public)));
      break;
    }
    default:
      content = octets(key.private!);
  }
  return type === "pkcs8" ? sequence(integer(0), encodeAlgorithm(key), octets(content)) : content;
}

export function writePublicKey(key: AsymmetricKey, type: "pkcs1" | "spki", isPem: boolean): Uint8Array | string {
  const bytes = encodePublic(key, type);
  return isPem ? writePem(type === "pkcs1" ? "RSA PUBLIC KEY" : "PUBLIC KEY", bytes) : bytes;
}

export function writePrivateKey(
  key: AsymmetricKey,
  type: "pkcs1" | "pkcs8" | "sec1",
  isPem: boolean,
  cipher?: string,
  passphrase?: Passphrase,
): Uint8Array | string {
  const bytes = encodePrivate(key, type);
  if (type === "pkcs8") {
    const whole = cipher ? encryptPkcs8(bytes, cipher, passphrase!) : bytes;
    return isPem ? writePem(cipher ? "ENCRYPTED PRIVATE KEY" : "PRIVATE KEY", whole) : whole;
  }
  if (!isPem) return bytes;
  const label = type === "pkcs1" ? "RSA PRIVATE KEY" : "EC PRIVATE KEY";
  if (!cipher) return writePem(label, bytes);
  const encrypted = encryptPem(bytes, cipher, passphrase!);
  return writePem(label, encrypted.bytes, encrypted.headers);
}

/* ------------------------------------------------------------------ */
/*  JSON Web Keys                                                      */
/* ------------------------------------------------------------------ */

export type Jwk = Record<string, string>;

const fromBase64 = (text: string): Uint8Array => decodeBase64(text.replace(/=+$/, ""), true);
const numberToBase64 = (value: bigint, length?: number): string => bytesToBase64url(toBytes(value, length));

export function writeJwk(key: AsymmetricKey, isPrivate: boolean): Jwk {
  switch (key.type) {
    case "rsa": {
      const jwk: Jwk = { kty: "RSA", n: numberToBase64(key.public.n), e: numberToBase64(key.public.e) };
      if (!isPrivate) return jwk;
      for (const name of ["d", "p", "q", "dp", "dq", "qi"] as const) jwk[name] = numberToBase64(key.private![name]);
      return jwk;
    }
    case "ec": {
      const { jwk: crv, size, name } = key.curve;
      if (!crv) throw nativeError(Error, "ERR_CRYPTO_JWK_UNSUPPORTED_CURVE", `Unsupported JWK EC curve: ${name}.`);
      const x = bytesToBase64url(key.public.subarray(1, 1 + size));
      const y = bytesToBase64url(key.public.subarray(1 + size));
      return { kty: "EC", x, y, crv, ...(isPrivate ? { d: bytesToBase64url(key.private!) } : {}) };
    }
    case "rsa-pss":
    case "dsa":
    case "dh":
      throw nativeError(Error, "ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE", "Unsupported JWK Key Type.");
    default: {
      const jwk: Jwk = { crv: FIXED_CURVES[key.type].jwk };
      if (isPrivate) jwk.d = bytesToBase64url(key.private!);
      return { ...jwk, x: bytesToBase64url(key.public), kty: "OKP" };
    }
  }
}

/** The names of the members have been checked; undefined if what is in them isn't a key. */
export function readJwk(jwk: Jwk, isPrivate: boolean): AsymmetricKey | undefined {
  if (jwk.kty === "RSA") {
    const number = (name: string): bigint => toNumber(fromBase64(jwk[name]));
    const numbers = { n: number("n"), e: number("e") };
    if (!isPrivate) return { type: "rsa", public: numbers };
    const [d, p, q, dp, dq, qi] = ["d", "p", "q", "dp", "dq", "qi"].map(number);
    const key = { ...numbers, d, p, q, dp, dq, qi };
    return { type: "rsa", public: key, private: key };
  }
  if (jwk.kty === "EC") {
    const curve = curveWithJwkName(jwk.crv)!;
    const point = new Uint8Array(1 + 2 * curve.size);
    const [x, y] = [fromBase64(jwk.x), fromBase64(jwk.y)];
    if (x.length > curve.size || y.length > curve.size) return undefined;
    point[0] = 4;
    point.set(x, 1 + curve.size - x.length);
    point.set(y, point.length - y.length);
    try {
      curve.point(point);
    } catch {
      return undefined;
    }
    const key: EcKey = { type: "ec", curve, isExplicit: false, public: point };
    if (isPrivate) key.private = toBytes(toNumber(fromBase64(jwk.d)), scalarSize(curve));
    return key;
  }
  const type = (Object.keys(FIXED_CURVES) as FixedCurve[]).find((name) => FIXED_CURVES[name].jwk === jwk.crv)!;
  const bytes = fromBase64(isPrivate ? jwk.d : jwk.x);
  if (bytes.length !== FIXED_CURVES[type].size) return undefined;
  return isPrivate ? { type, public: publicKeyOf(type, bytes), private: bytes } : { type, public: bytes };
}

/* ------------------------------------------------------------------ */
/*  About keys                                                         */
/* ------------------------------------------------------------------ */

/** Whether the public keys are the same, which is all that OpenSSL looks at too. */
export function isSameKey(a: AsymmetricKey, b: AsymmetricKey): boolean {
  if (a.type !== b.type) return false;
  const [one, other] = [encodePublic(a, "spki"), encodePublic(b, "spki")];
  return one.length === other.length && one.every((byte, i) => byte === other[i]);
}

export function describeKey(key: AsymmetricKey): Record<string, unknown> {
  switch (key.type) {
    case "rsa":
    case "rsa-pss": {
      const details = { modulusLength: bitLength(key.public.n), publicExponent: key.public.e };
      if (!key.limits) return details;
      const { digest, maskDigest, saltLength } = key.limits;
      return { ...details, hashAlgorithm: digest.name, mgf1HashAlgorithm: maskDigest.name, saltLength };
    }
    case "dsa":
      return { modulusLength: bitLength(key.public.p), divisorLength: bitLength(key.public.q) };
    case "ec":
      return { namedCurve: key.curve.name };
    default:
      return {};
  }
}
