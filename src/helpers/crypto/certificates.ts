// X.509 certificates: what is in one, and whether it belongs to another or to a key.

import {
  findHost,
  findMailbox,
  hasIp,
  isSameName,
  latin1,
  type NameOptions,
  type Names,
  writeGeneralName,
  writeName,
} from "./certificate-names.js";
import { type Der, readDer, readPems, readSequence, TAG } from "./der.js";
import { type Digest, findDigest } from "./digests.js";
import { opensslError } from "./errors.js";
import { type AsymmetricKey, isSameKey, readPssLimits, readSpki } from "./key-data.js";
import { PADDING, type SignatureOptions, verifyMessage } from "./signatures.js";

const EXTENSION = {
  subjectKeyId: "2.5.29.14",
  keyUsage: "2.5.29.15",
  subjectAltName: "2.5.29.17",
  basicConstraints: "2.5.29.19",
  authorityKeyId: "2.5.29.35",
  extendedKeyUsage: "2.5.29.37",
  infoAccess: "1.3.6.1.5.5.7.1.1",
};

const ACCESS_METHODS: Record<string, string> = {
  "1.3.6.1.5.5.7.48.1": "OCSP",
  "1.3.6.1.5.5.7.48.2": "CA Issuers",
  "1.3.6.1.5.5.7.48.3": "AD Time Stamping",
  "1.3.6.1.5.5.7.48.5": "CA Repository",
};

/* ------------------------------------------------------------------ */
/*  Signatures                                                         */
/* ------------------------------------------------------------------ */

type KeyType = AsymmetricKey["type"];

const PSS = "1.2.840.113549.1.1.10";

/** The key and digest of each signature algorithm. */
const SIGNATURES: Record<string, [key: KeyType, digest?: string]> = {
  "1.2.840.113549.1.1.4": ["rsa", "md5"],
  "1.2.840.113549.1.1.5": ["rsa", "sha1"],
  "1.2.840.113549.1.1.11": ["rsa", "sha256"],
  "1.2.840.113549.1.1.12": ["rsa", "sha384"],
  "1.2.840.113549.1.1.13": ["rsa", "sha512"],
  "1.2.840.113549.1.1.14": ["rsa", "sha224"],
  "1.2.840.113549.1.1.15": ["rsa", "sha512-224"],
  "1.2.840.113549.1.1.16": ["rsa", "sha512-256"],
  "2.16.840.1.101.3.4.3.14": ["rsa", "sha3-256"],
  "2.16.840.1.101.3.4.3.15": ["rsa", "sha3-384"],
  "2.16.840.1.101.3.4.3.16": ["rsa", "sha3-512"],
  "1.2.840.10045.4.1": ["ec", "sha1"],
  "1.2.840.10045.4.3.1": ["ec", "sha224"],
  "1.2.840.10045.4.3.2": ["ec", "sha256"],
  "1.2.840.10045.4.3.3": ["ec", "sha384"],
  "1.2.840.10045.4.3.4": ["ec", "sha512"],
  "2.16.840.1.101.3.4.3.10": ["ec", "sha3-256"],
  "2.16.840.1.101.3.4.3.11": ["ec", "sha3-384"],
  "2.16.840.1.101.3.4.3.12": ["ec", "sha3-512"],
  "1.2.840.10040.4.3": ["dsa", "sha1"],
  "2.16.840.1.101.3.4.3.1": ["dsa", "sha224"],
  "2.16.840.1.101.3.4.3.2": ["dsa", "sha256"],
  "1.3.101.112": ["ed25519"],
  "1.3.101.113": ["ed448"],
};

const signatureKey = (oid: string): KeyType | undefined => (oid === PSS ? "rsa" : SIGNATURES[oid]?.[0]);
const plainType = (key: AsymmetricKey): KeyType => (key.type === "rsa-pss" ? "rsa" : key.type);

/** Whether `message` is signed as an AlgorithmIdentifier says. */
function isSigned(message: Uint8Array, algorithm: Der, signature: Uint8Array, key: AsymmetricKey): boolean {
  const [type, parameters] = algorithm.items;
  let digest: Digest | undefined;
  let options: SignatureOptions = {};
  if (type.oid === PSS) {
    const limits = readPssLimits(parameters)!;
    digest = limits.digest;
    options = { padding: PADDING.pss, saltLength: limits.saltLength };
  } else {
    const [, name] = SIGNATURES[type.oid] ?? [];
    digest = name ? findDigest(name) : undefined;
  }
  if (signatureKey(type.oid) !== plainType(key)) return false;
  try {
    return verifyMessage(key, digest, message, signature, options);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/*  Certificates                                                       */
/* ------------------------------------------------------------------ */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** UTCTime has two digits for the year, from 1950 on. */
function readTime(time: Der): Date {
  const text = latin1(time.content);
  const isShort = time.tag === TAG.utcTime;
  const year = isShort ? (Number(text.slice(0, 2)) < 50 ? "20" : "19") + text.slice(0, 2) : text.slice(0, 4);
  const [month, day, hour, minute, second] = text.slice(isShort ? 2 : 4).match(/\d\d/g) ?? [];
  return new Date(`${year}-${month}-${day}T${hour}:${minute}:${second ?? "00"}Z`);
}

export function writeTime(date: Date): string {
  const day = String(date.getUTCDate()).padStart(2);
  return `${MONTHS[date.getUTCMonth()]} ${day} ${date.toISOString().slice(11, 19)} ${date.getUTCFullYear()} GMT`;
}

export class X509 {
  /** All of it, and the part that is signed. */
  readonly raw: Uint8Array;
  readonly #signed: Der;
  readonly #algorithm: Der;
  readonly #signature: Uint8Array;
  readonly #serial: Der;
  readonly #issuer: Der;
  readonly #validity: Der[];
  readonly #subject: Der;
  readonly #extensions = new Map<string, Der>();
  readonly key: AsymmetricKey;

  constructor(bytes: Uint8Array) {
    const whole = readDer(bytes).expect(TAG.sequence);
    this.raw = whole.whole.slice();
    const [signed, algorithm, signature] = readSequence(this.raw);
    const fields = signed.expect(TAG.sequence).items;
    // (the version is in front, if it isn't the first)
    if (fields[0].tag !== 0xa0) fields.unshift(signed);
    const [, serial, , issuer, validity, subject, key, ...rest] = fields;
    this.#signed = signed;
    this.#algorithm = algorithm;
    this.#signature = signature.bits;
    this.#serial = serial;
    this.#issuer = issuer;
    this.#validity = validity.items;
    this.#subject = subject;
    this.key = readSpki(key.whole);
    const extensions = rest.find(({ tag }) => tag === 0xa3)?.items[0].items ?? [];
    for (const { items } of extensions) this.#extensions.set(items[0].oid, readDer(items[items.length - 1].bytes));
  }

  /** A certificate in PEM form or else in DER. */
  static read(bytes: Uint8Array): X509 {
    const text = latin1(bytes);
    const pem = readPems(text).find(({ label }) => /^(X509 |TRUSTED )?CERTIFICATE$/.test(label));
    if (pem) return new X509(pem.bytes);
    if (/-----BEGIN (X509 |TRUSTED )?CERTIFICATE-----/.test(text)) throw opensslError("04800064", "pem", "bad base64 decode");
    try {
      return new X509(bytes);
    } catch {
      throw opensslError("0480006C", "pem", "no start line");
    }
  }

  get subject(): string {
    return writeName(this.#subject);
  }

  get issuer(): string {
    return writeName(this.#issuer);
  }

  get subjectName(): Der {
    return this.#subject;
  }

  get issuerName(): Der {
    return this.#issuer;
  }

  get #names(): Names {
    return { subject: this.#subject, alternatives: this.#extensions.get(EXTENSION.subjectAltName)?.items ?? [] };
  }

  get subjectAltName(): string | undefined {
    return this.#extensions.get(EXTENSION.subjectAltName)?.items.map(writeGeneralName).join(", ");
  }

  get infoAccess(): string | undefined {
    const access = this.#extensions.get(EXTENSION.infoAccess)?.items;
    return access
      ?.map(({ items: [method, place] }) => `${ACCESS_METHODS[method.oid] ?? method.oid} - ${writeGeneralName(place)}`)
      .join("\n");
  }

  get validFrom(): Date {
    return readTime(this.#validity[0]);
  }

  get validTo(): Date {
    return readTime(this.#validity[1]);
  }

  /** What the key is for, as identifiers. */
  get purposes(): string[] | undefined {
    return this.#extensions.get(EXTENSION.extendedKeyUsage)?.items.map(({ oid }) => oid);
  }

  get serialNumber(): string {
    const hex = Array.from(this.#serial.content, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return hex.replace(/^(00)+(?=..)/, "").toUpperCase();
  }

  /** Whether it may sign certificates: bit 5 of the key usage. */
  get #canSign(): boolean {
    const usage = this.#extensions.get(EXTENSION.keyUsage);
    return !usage || (usage.bits[0] & 0x04) !== 0;
  }

  get isCa(): boolean {
    const [isCa] = this.#extensions.get(EXTENSION.basicConstraints)?.items ?? [];
    return this.#canSign && isCa?.tag === TAG.boolean && isCa.content[0] !== 0;
  }

  findHost(host: string, options: NameOptions): string | undefined {
    return findHost(this.#names, host, options);
  }

  findMailbox(mailbox: string, options: NameOptions): string | undefined {
    return findMailbox(this.#names, mailbox, options);
  }

  hasIp(ip: Uint8Array): boolean {
    return hasIp(this.#names, ip);
  }

  /** Whether `issuer` could be the one that signed this; the signature isn't looked at. */
  isIssuedBy(issuer: X509): boolean {
    if (!isSameName(this.#issuer, issuer.#subject)) return false;
    for (const part of this.#extensions.get(EXTENSION.authorityKeyId)?.items ?? []) {
      const id = issuer.#extensions.get(EXTENSION.subjectKeyId);
      if (part.tag === 0x80 && id && latin1(id.bytes) !== latin1(part.content)) return false;
      if (part.tag === 0x82 && latin1(part.content) !== latin1(issuer.#serial.content)) return false;
      const name = part.tag === 0xa1 ? part.items.find(({ tag }) => tag === 0xa4) : undefined;
      if (name && !isSameName(name.items[0], issuer.#issuer)) return false;
    }
    return signatureKey(this.#algorithm.items[0].oid) === plainType(issuer.key) && issuer.#canSign;
  }

  isSignedWith(key: AsymmetricKey): boolean {
    return isSigned(this.#signed.whole, this.#algorithm, this.#signature, key);
  }

  hasKey(key: AsymmetricKey): boolean {
    return isSameKey({ ...key, private: undefined }, this.key);
  }
}

/* ------------------------------------------------------------------ */
/*  Signed public keys (SPKAC, of the old <keygen> element)            */
/* ------------------------------------------------------------------ */

export class SignedPublicKey {
  readonly #items: Der[];
  readonly key: AsymmetricKey;
  readonly challenge: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#items = readSequence(bytes);
    const [key, challenge] = this.#items[0].items;
    this.key = readSpki(key.whole);
    this.challenge = challenge.content;
  }

  get isValid(): boolean {
    const [content, algorithm, signature] = this.#items;
    return isSigned(content.whole, algorithm, signature.bits, this.key);
  }
}
