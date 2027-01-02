// X509Certificate and Certificate: Node's lib/internal/crypto/x509.js and
// certificate.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  invalidArgValue,
  nativeError,
  requireBoolean,
  requireObject,
  requireString,
} from "../helpers/argument-errors.js";
import { isIP, parseIP } from "../helpers/ip-address.js";
import { type NameOptions, readName } from "../helpers/crypto/certificate-names.js";
import { SignedPublicKey, writeTime, X509 } from "../helpers/crypto/certificates.js";
import { type Der, writePem } from "../helpers/crypto/der.js";
import { digestOf, findDigest } from "../helpers/crypto/digests.js";
import { type AsymmetricKey, writePublicKey } from "../helpers/crypto/key-data.js";
import { bitLength, toBytes } from "../helpers/crypto/numbers.js";
import { Buffer } from "./buffer.js";
import { type BinaryLike, bytesOf, kHandle, toBuffer, viewOf } from "./crypto-common.js";
import { isKeyObject, KeyHandle, type KeyObject, PublicKeyObject } from "./crypto-keys.js";
import { inspect } from "./util.js";

/* ------------------------------------------------------------------ */
/*  Certificates                                                       */
/* ------------------------------------------------------------------ */

function checkOptions(options: unknown = {}): NameOptions {
  requireObject(options, "options");
  const given = options as NameOptions;
  for (const name of ["wildcards", "partialWildcards", "multiLabelWildcards", "singleLabelSubdomains"] as const) {
    if (given[name] !== undefined) requireBoolean(given[name], `options.${name}`);
  }
  const { subject = "default" } = given;
  if (!["default", "always", "never"].includes(subject)) throw invalidArgValue("options.subject", subject);
  return given;
}

/** A zero is only allowed as the last character, which is ignored then. */
function checkName(name: string): string {
  if (name.slice(0, Math.max(1, name.length - 1)).includes("\0")) {
    throw nativeError(TypeError, "ERR_INVALID_ARG_VALUE", "Invalid name");
  }
  return name.length > 1 && name.endsWith("\0") ? name.slice(0, -1) : name;
}

function ipBytes(ip: string): Uint8Array {
  const parsed = parseIP(ip, isIP(ip) === 6 ? 6 : 4);
  if (!parsed) throw nativeError(TypeError, "ERR_INVALID_ARG_VALUE", "Invalid IP");
  return toBytes(parsed.value, parsed.family === 6 ? 16 : 4);
}

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex").toUpperCase();

function legacyName(name: Der): Record<string, string | string[]> {
  const found: Record<string, string | string[]> = Object.create(null);
  for (const { name: type, value } of readName(name).flat()) {
    found[type] = type in found ? ([] as string[]).concat(found[type], value) : value;
  }
  return found;
}

function legacyInfoAccess(text: string): Record<string, string[]> {
  const found: Record<string, string[]> = Object.create(null);
  for (const [, key, value] of text.matchAll(/([^\n:]*):([^\n]*)(?:\n|$)/g)) {
    (found[key] ??= []).push(value.startsWith('"') ? JSON.parse(value) : value);
  }
  return found;
}

function legacyKey(key: AsymmetricKey): Record<string, unknown> {
  if (key.type === "rsa" || key.type === "rsa-pss") {
    const { n, e } = key.public;
    return {
      modulus: hexOf(toBytes(n)),
      bits: bitLength(n),
      exponent: `0x${e.toString(16)}`,
      pubkey: toBuffer(writePublicKey(key, "spki", false) as Uint8Array),
    };
  }
  if (key.type !== "ec") return {};
  const { curve } = key;
  return {
    bits: bitLength(curve.order),
    pubkey: Buffer.from(key.public),
    asn1Curve: curve.name,
    ...(curve.jwk?.startsWith("P-") ? { nistCurve: curve.jwk } : {}),
  };
}

const INSPECTED = [
  "subject",
  "subjectAltName",
  "issuer",
  "infoAccess",
  "validFrom",
  "validTo",
  "validFromDate",
  "validToDate",
  "fingerprint",
  "fingerprint256",
  "fingerprint512",
  "keyUsage",
  "serialNumber",
] as const;

export class X509Certificate {
  readonly #certificate: X509;
  readonly #known = new Map<string, unknown>();

  constructor(buffer: BinaryLike) {
    const bytes = typeof buffer === "string" ? Buffer.from(buffer) : buffer;
    if (!ArrayBuffer.isView(bytes)) {
      throw invalidArgType("buffer", "of type string or an instance of Buffer, TypedArray, or DataView", bytes);
    }
    this.#certificate = X509.read(viewOf(bytes));
  }

  /** (reading a part twice gives the same object) */
  #once<T>(name: string, read: (certificate: X509) => T): T {
    if (!this.#known.has(name)) this.#known.set(name, read(this.#certificate));
    return this.#known.get(name) as T;
  }

  #fingerprint(digest: string): string {
    return this.#once(digest, ({ raw }) => hexOf(digestOf(findDigest(digest)!, raw)).replace(/..(?=.)/g, "$&:"));
  }

  [Symbol.for("nodejs.util.inspect.custom")](depth: number, options: { depth?: number | null }): unknown {
    if (depth < 0) return this;
    const parts = Object.fromEntries(INSPECTED.map((name) => [name, this[name]]));
    return `X509Certificate ${inspect(parts, { ...options, depth: options.depth == null ? null : options.depth - 1 })}`;
  }

  get subject(): string {
    return this.#once("subject", ({ subject }) => subject);
  }

  get subjectAltName(): string | undefined {
    return this.#once("subjectAltName", ({ subjectAltName }) => subjectAltName);
  }

  get issuer(): string {
    return this.#once("issuer", ({ issuer }) => issuer);
  }

  /** (only known of a certificate that came with a connection) */
  get issuerCertificate(): X509Certificate | undefined {
    return undefined;
  }

  get infoAccess(): string | undefined {
    return this.#once("infoAccess", ({ infoAccess }) => infoAccess);
  }

  get validFrom(): string {
    return writeTime(this.validFromDate);
  }

  get validTo(): string {
    return writeTime(this.validToDate);
  }

  get validFromDate(): Date {
    return this.#once("validFrom", ({ validFrom }) => validFrom);
  }

  get validToDate(): Date {
    return this.#once("validTo", ({ validTo }) => validTo);
  }

  get fingerprint(): string {
    return this.#fingerprint("sha1");
  }

  get fingerprint256(): string {
    return this.#fingerprint("sha256");
  }

  get fingerprint512(): string {
    return this.#fingerprint("sha512");
  }

  get keyUsage(): string[] | undefined {
    return this.#once("keyUsage", ({ purposes }) => purposes);
  }

  get serialNumber(): string {
    return this.#certificate.serialNumber;
  }

  get raw(): Buffer {
    return this.#once("raw", ({ raw }) => toBuffer(raw));
  }

  get publicKey(): PublicKeyObject {
    return this.#once("publicKey", ({ key }) => new PublicKeyObject(new KeyHandle("public", key)));
  }

  toString(): string {
    return this.#once("pem", ({ raw }) => writePem("CERTIFICATE", raw));
  }

  toJSON(): string {
    return this.toString();
  }

  get ca(): boolean {
    return this.#certificate.isCa;
  }

  checkHost(name: string, options?: NameOptions): string | undefined {
    requireString(name, "name");
    return this.#certificate.findHost(checkName(name), checkOptions(options));
  }

  checkEmail(email: string, options?: NameOptions): string | undefined {
    requireString(email, "email");
    const checked = checkOptions(options);
    return this.#certificate.findMailbox(checkName(email), checked) === undefined ? undefined : email;
  }

  checkIP(ip: string, options?: NameOptions): string | undefined {
    requireString(ip, "ip");
    checkOptions(options);
    return this.#certificate.hasIp(ipBytes(ip)) ? ip : undefined;
  }

  checkIssued(otherCert: X509Certificate): boolean {
    if (!(otherCert instanceof X509Certificate)) {
      throw invalidArgType("otherCert", "an instance of X509Certificate", otherCert);
    }
    return this.#certificate.isIssuedBy(otherCert.#certificate);
  }

  checkPrivateKey(pkey: KeyObject): boolean {
    if (!isKeyObject(pkey)) throw invalidArgType("pkey", "an instance of KeyObject", pkey);
    if (pkey.type !== "private") throw invalidArgValue("pkey", pkey);
    return this.#certificate.hasKey(pkey[kHandle].data as AsymmetricKey);
  }

  verify(pkey: KeyObject): boolean {
    if (!isKeyObject(pkey)) throw invalidArgType("pkey", "an instance of KeyObject", pkey);
    if (pkey.type !== "public") throw invalidArgValue("pkey", pkey);
    return this.#certificate.isSignedWith(pkey[kHandle].data as AsymmetricKey);
  }

  /** What `tlsSocket.getPeerCertificate()` gives. */
  toLegacyObject(): Record<string, unknown> {
    const { subjectAltName, infoAccess, keyUsage } = this;
    const { subjectName, issuerName, key } = this.#certificate;
    return {
      subject: legacyName(subjectName),
      issuer: legacyName(issuerName),
      ...(subjectAltName === undefined ? {} : { subjectaltname: subjectAltName }),
      ...(infoAccess === undefined ? {} : { infoAccess: legacyInfoAccess(infoAccess) }),
      ca: this.ca,
      ...legacyKey(key),
      valid_from: this.validFrom,
      valid_to: this.validTo,
      fingerprint: this.fingerprint,
      fingerprint256: this.fingerprint256,
      fingerprint512: this.fingerprint512,
      ...(keyUsage === undefined ? {} : { ext_key_usage: keyUsage }),
      serialNumber: this.serialNumber,
      raw: this.raw,
    };
  }
}

/* ------------------------------------------------------------------ */
/*  Signed public keys                                                 */
/* ------------------------------------------------------------------ */

/** Gives nothing if it can't be read, as Node does. */
function readSpkac<T>(spkac: BinaryLike, encoding: string | undefined, read: (key: SignedPublicKey) => T, other: T): T | "" {
  const bytes = bytesOf(spkac, "spkac", encoding);
  if (bytes.length === 0) return "";
  try {
    // (it's base64, after "SPKAC=" in some files)
    return read(new SignedPublicKey(Buffer.from(Buffer.from(bytes).toString("latin1").trim(), "base64")));
  } catch {
    return other;
  }
}

function verifySpkac(spkac: BinaryLike, encoding?: string): boolean | "" {
  return readSpkac(spkac, encoding, (key) => key.isValid, false);
}

function exportPublicKey(spkac: BinaryLike, encoding?: string): Buffer | "" {
  const write = ({ key }: SignedPublicKey): Buffer => Buffer.from(writePublicKey(key, "spki", true) as string);
  return readSpkac<Buffer | "">(spkac, encoding, write, "");
}

function exportChallenge(spkac: BinaryLike, encoding?: string): Buffer | "" {
  return readSpkac<Buffer | "">(spkac, encoding, ({ challenge }) => Buffer.from(challenge), "");
}

export interface CertificateMethods {
  verifySpkac: typeof verifySpkac;
  exportPublicKey: typeof exportPublicKey;
  exportChallenge: typeof exportChallenge;
}

export const Certificate = function (this: CertificateMethods) {
  if (!(this instanceof (Certificate as unknown as Function))) return new Certificate();
} as unknown as CertificateMethods & { new (): CertificateMethods; (): CertificateMethods; prototype: any };
Object.assign(Certificate.prototype, { verifySpkac, exportPublicKey, exportChallenge });
Object.assign(Certificate, { exportChallenge, exportPublicKey, verifySpkac });
