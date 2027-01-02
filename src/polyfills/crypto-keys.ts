// KeyObject, and what programs can give as a key: Node's lib/internal/crypto/keys.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  invalidArgValue,
  nativeError,
  nodeError,
  requireObject,
  requireString,
} from "../helpers/argument-errors.js";
import { isSame } from "../helpers/crypto/cipher-modes.js";
import {
  type AsymmetricKey,
  describeKey,
  isSameKey,
  type Jwk,
  type KeyEncoding,
  readJwk,
  readPrivateKey,
  readPublicKey,
  writeJwk,
  writePrivateKey,
  writePublicKey,
} from "../helpers/crypto/key-data.js";
import { bytesToBase64url } from "../helpers/byte-encoding.js";
import { withName } from "../helpers/class-names.js";
import { Buffer } from "./buffer.js";
import { type BinaryLike, bytesOf, isBuffer, kHandle, toBuffer } from "./crypto-common.js";

const kKeyType = Symbol("kKeyType");

type KeyKind = "secret" | "public" | "private";

/** What a KeyObject is about: bytes if it's secret, and else the numbers of the key. */
export class KeyHandle {
  constructor(
    readonly kind: KeyKind,
    readonly data: Uint8Array | AsymmetricKey,
  ) {}
}

const wrongKind = (kind: string, expected: string): Error =>
  nodeError(TypeError, "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", `Invalid key object type ${kind}, expected ${expected}.`);
const incompatibleOptions = (encoding: string, message: string): Error =>
  nodeError(
    Error,
    "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
    `The selected key encoding ${encoding} ${message}.`,
  );

/* ------------------------------------------------------------------ */
/*  Keys of the browser                                                */
/* ------------------------------------------------------------------ */

// The browser doesn't say what is in a CryptoKey, at least not right away, so
// what they are made of is kept with them.
const handles = new WeakMap<object, () => KeyHandle>();

export const isCryptoKey = (value: unknown): value is CryptoKey =>
  typeof CryptoKey !== "undefined" && value instanceof CryptoKey;

function handleOfCryptoKey(key: CryptoKey): KeyHandle {
  const make = handles.get(key);
  if (!make) throw invalidArgValue("key", key, "was made where Node.js can't see it");
  const handle = make();
  handles.set(key, () => handle);
  return handle;
}

/** `data` has to stay as it is. */
function rememberKey(key: CryptoKey, format: string, data: Uint8Array | JsonWebKey): void {
  const kind = key.type as KeyKind;
  handles.set(key, () => {
    if (kind === "secret") {
      const bytes = format === "jwk" ? Buffer.from((data as JsonWebKey).k!, "base64url") : (data as Uint8Array);
      return new KeyHandle(kind, bytes);
    }
    const options =
      format === "raw"
        ? { key: rawPublicJwk(key, data as Uint8Array), format: "jwk" }
        : { key: data, format: format === "jwk" ? "jwk" : "der", type: format };
    return (kind === "private" ? createPrivateKey(options as never) : createPublicKey(options as never))[kHandle];
  });
}

function rawPublicJwk({ algorithm }: CryptoKey, bytes: Uint8Array): Jwk {
  const { namedCurve } = algorithm as EcKeyAlgorithm;
  if (!namedCurve) return { kty: "OKP", crv: algorithm.name, x: bytesToBase64url(bytes) };
  const size = (bytes.length - 1) / 2;
  const x = bytesToBase64url(bytes.subarray(1, 1 + size));
  return { kty: "EC", crv: namedCurve, x, y: bytesToBase64url(bytes.subarray(1 + size)) };
}

/** From here on, KeyObject.from() works on the keys that `subtle` makes. */
export function trackCryptoKeys(subtle: SubtleCrypto): void {
  const importKey = subtle.importKey.bind(subtle) as (...args: unknown[]) => Promise<CryptoKey>;
  const generateKey = subtle.generateKey.bind(subtle) as (...args: unknown[]) => Promise<CryptoKey | CryptoKeyPair>;

  const own = {
    async importKey(format: string, keyData: any, ...rest: unknown[]): Promise<CryptoKey> {
      const isBinary = isBuffer(keyData) || ArrayBuffer.isView(keyData);
      const copy = isBinary ? Uint8Array.from(bytesOf(keyData, "keyData")) : { ...keyData };
      const key = await importKey(format, keyData, ...rest);
      rememberKey(key, format, copy);
      return key;
    },
    async generateKey(algorithm: unknown, extractable: boolean, usages: unknown): Promise<CryptoKey | CryptoKeyPair> {
      // one that can't be exported is made as one that can, and then imported
      const made = await generateKey(algorithm, true, usages);
      const finish = async (key: CryptoKey, format: "raw" | "pkcs8" | "spki"): Promise<CryptoKey> => {
        const data = new Uint8Array(await subtle.exportKey(format, key));
        const isHidden = !extractable && format !== "spki";
        const final = isHidden ? await importKey(format, data, key.algorithm, false, key.usages) : key;
        rememberKey(final, format, data);
        return final;
      };
      if (!("privateKey" in made)) return finish(made, "raw");
      const [publicKey, privateKey] = await Promise.all([
        finish(made.publicKey, "spki"),
        finish(made.privateKey, "pkcs8"),
      ]);
      return { publicKey, privateKey };
    },
  };
  for (const [name, value] of Object.entries(own)) {
    Object.defineProperty(subtle, name, { value, configurable: true, writable: true });
  }
}

/* ------------------------------------------------------------------ */
/*  KeyObject                                                          */
/* ------------------------------------------------------------------ */

export class KeyObject {
  readonly [kHandle]!: KeyHandle;
  readonly [kKeyType]: KeyKind;

  constructor(type: KeyKind, handle: KeyHandle) {
    if (type !== "secret" && type !== "public" && type !== "private") throw invalidArgValue("type", type);
    if (typeof handle !== "object" || !(handle instanceof KeyHandle)) {
      throw invalidArgType("handle", "of type object", handle);
    }
    this[kKeyType] = type;
    Object.defineProperty(this, kHandle, { value: handle, enumerable: false });
  }

  get type(): KeyKind {
    return this[kKeyType];
  }

  static from(key: CryptoKey): KeyObject {
    if (!isCryptoKey(key)) throw invalidArgType("key", "an instance of CryptoKey", key);
    return keyObjectOf(handleOfCryptoKey(key));
  }

  equals(otherKeyObject: KeyObject): boolean {
    if (!isKeyObject(otherKeyObject)) throw invalidArgType("otherKeyObject", "an instance of KeyObject", otherKeyObject);
    if (otherKeyObject.type !== this.type) return false;
    const [a, b] = [this[kHandle].data, otherKeyObject[kHandle].data];
    return a instanceof Uint8Array ? isSame(a, b as Uint8Array) : isSameKey(a, b as AsymmetricKey);
  }
}
Object.defineProperty(KeyObject.prototype, Symbol.toStringTag, { value: "KeyObject", configurable: true });

export const isKeyObject = (value: unknown): value is KeyObject =>
  value != null && (value as KeyObject)[kKeyType] !== undefined;

export class SecretKeyObject extends KeyObject {
  constructor(handle: KeyHandle) {
    super("secret", handle);
  }

  get symmetricKeySize(): number {
    return (this[kHandle].data as Uint8Array).length;
  }

  export(options?: { format?: "buffer" | "jwk" }): Buffer | Jwk {
    const bytes = this[kHandle].data as Uint8Array;
    if (options !== undefined) {
      requireObject(options, "options");
      const { format } = options;
      if (format === "jwk") return { kty: "oct", k: bytesToBase64url(bytes) };
      if (format !== undefined && format !== "buffer") {
        throw invalidArgValue("options.format", format, "must be one of: undefined, 'buffer', 'jwk'");
      }
    }
    return Buffer.from(bytes);
  }
}

interface KeyEncodingOptions {
  format?: "pem" | "der" | "jwk";
  type?: KeyEncoding;
  cipher?: string;
  passphrase?: BinaryLike;
  encoding?: string;
}

abstract class AsymmetricKeyObject extends KeyObject {
  #details: Record<string, unknown> | undefined;

  get asymmetricKeyType(): AsymmetricKey["type"] {
    return (this[kHandle].data as AsymmetricKey).type;
  }

  get asymmetricKeyDetails(): Record<string, unknown> {
    return (this.#details ??= describeKey(this[kHandle].data as AsymmetricKey));
  }
}

export class PublicKeyObject extends AsymmetricKeyObject {
  constructor(handle: KeyHandle) {
    super("public", handle);
  }

  export(options?: KeyEncodingOptions): Buffer | string | Jwk {
    return exportKey(this[kHandle].data as AsymmetricKey, "public", options?.format === "jwk" ? { format: "jwk" } : parsePublicEncoding(options, this.asymmetricKeyType));
  }
}

export class PrivateKeyObject extends AsymmetricKeyObject {
  constructor(handle: KeyHandle) {
    super("private", handle);
  }

  export(options?: KeyEncodingOptions): Buffer | string | Jwk {
    const key = this[kHandle].data as AsymmetricKey;
    if (options?.format !== "jwk") return exportKey(key, "private", parsePrivateEncoding(options, this.asymmetricKeyType));
    if (options.passphrase !== undefined) throw incompatibleOptions("jwk", "does not support encryption");
    return exportKey(key, "private", { format: "jwk" });
  }
}

withName("SecretKeyObject", SecretKeyObject);
withName("AsymmetricKeyObject", AsymmetricKeyObject);
withName("PublicKeyObject", PublicKeyObject);
withName("PrivateKeyObject", PrivateKeyObject);

const keyObjectOf = (handle: KeyHandle): KeyObject =>
  new { secret: SecretKeyObject, public: PublicKeyObject, private: PrivateKeyObject }[handle.kind](handle);

/* ------------------------------------------------------------------ */
/*  Encodings                                                          */
/* ------------------------------------------------------------------ */

export interface ParsedEncoding {
  format: "pem" | "der" | "jwk";
  type?: KeyEncoding;
  cipher?: string;
  passphrase?: Uint8Array;
}

export function exportKey(key: AsymmetricKey, kind: "public" | "private", encoding: ParsedEncoding): Buffer | string | Jwk {
  const { format, type, cipher, passphrase } = encoding;
  if (format === "jwk") return writeJwk(key, kind === "private");
  const isPem = format === "pem";
  const written =
    kind === "public"
      ? writePublicKey(key, type as "spki", isPem)
      : writePrivateKey(key, type as "pkcs8", isPem, cipher, passphrase);
  return typeof written === "string" ? written : toBuffer(written);
}

function parseType(type: unknown, isRequired: boolean, keyType: string | undefined, isPublic: boolean | undefined, name: string): KeyEncoding | undefined {
  if (type === undefined && !isRequired) return undefined;
  if (type === "pkcs1") {
    if (keyType !== undefined && keyType !== "rsa") throw incompatibleOptions(type, "can only be used for RSA keys");
    return type;
  }
  if (type === "spki" && isPublic !== false) return type;
  if (type === "pkcs8" && isPublic !== true) return type;
  if (type === "sec1" && isPublic !== true) {
    if (keyType !== undefined && keyType !== "ec") throw incompatibleOptions(type, "can only be used for EC keys");
    return type;
  }
  throw invalidArgValue(name, type);
}

const isBytes = (value: unknown): value is BinaryLike =>
  typeof value === "string" || ArrayBuffer.isView(value) || isBuffer(value);

/** `keyType` is that of a key that is written, and isn't there for one that is read. */
function parseEncoding(options: unknown, keyType: string | undefined, isPublic: boolean | undefined, parent?: string): ParsedEncoding {
  requireObject(options, "options");
  const option = (name: string): string => (parent ? `options.${parent}.${name}` : `options.${name}`);
  const { format: givenFormat, type: givenType, cipher, passphrase, encoding } = options as KeyEncodingOptions;
  const isInput = keyType === undefined;
  const format = givenFormat === undefined && isInput ? "pem" : givenFormat;
  if (format !== "pem" && format !== "der" && format !== "jwk") throw invalidArgValue(option("format"), givenFormat);
  const type = parseType(givenType, (!isInput || format === "der") && format !== "jwk", keyType, isPublic, option("type"));
  if (isPublic === true) return { format, type };

  if (!isInput) {
    if (cipher != null) {
      if (typeof cipher !== "string") throw invalidArgValue(option("cipher"), cipher);
      if (format === "der" && (type === "pkcs1" || type === "sec1")) {
        throw incompatibleOptions(type, "does not support encryption");
      }
    } else if (passphrase !== undefined) throw invalidArgValue(option("cipher"), cipher);
  }
  if ((isInput ? passphrase !== undefined : cipher != null) && !isBytes(passphrase)) {
    throw invalidArgValue(option("passphrase"), passphrase);
  }
  return {
    format,
    type,
    cipher: cipher ?? undefined,
    passphrase: passphrase === undefined ? undefined : bytesOf(passphrase, "key.passphrase", encoding),
  };
}

export const parsePublicEncoding = (options: unknown, keyType?: string, parent?: string): ParsedEncoding =>
  parseEncoding(options, keyType, keyType ? true : undefined, parent);

export const parsePrivateEncoding = (options: unknown, keyType?: string, parent?: string): ParsedEncoding =>
  parseEncoding(options, keyType, false, parent);

/* ------------------------------------------------------------------ */
/*  What is given as a key                                             */
/* ------------------------------------------------------------------ */

export type KeyInput =
  | BinaryLike
  | KeyObject
  | CryptoKey
  | (KeyEncodingOptions & { key: BinaryLike | KeyObject | CryptoKey | Jwk });

/** What it's for: to use a key, or to make a KeyObject of it. */
type Purpose = "usePublic" | "usePrivate" | "createPublic" | "createPrivate";

const keyTypes = (isCreating: boolean): string =>
  isCreating
    ? "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView"
    : "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey";

function dataOf(key: KeyObject | CryptoKey, purpose: Purpose): AsymmetricKey {
  if (purpose === "createPrivate") throw invalidArgType("key", keyTypes(true), key);
  if (key.type !== "private") {
    if (purpose === "usePrivate" || purpose === "createPublic") throw wrongKind(key.type, "private");
    if (key.type !== "public") throw wrongKind(key.type, "private or public");
  }
  return (isKeyObject(key) ? key[kHandle] : handleOfCryptoKey(key)).data as AsymmetricKey;
}

function requireOneOf(value: unknown, name: string, values: string[]): void {
  requireString(value, name);
  if (!values.includes(value)) {
    throw invalidArgValue(name, value, `must be one of: ${values.map((each) => `'${each}'`).join(", ")}`);
  }
}

function dataOfJwk(key: unknown, isPublic: boolean): AsymmetricKey {
  requireObject(key, "key");
  const jwk = key as Jwk;
  if (jwk.kty !== "RSA" && jwk.kty !== "EC" && jwk.kty !== "OKP") {
    throw invalidArgValue("key.kty", jwk.kty, "must be one of: 'RSA', 'EC', 'OKP'");
  }
  const names = {
    RSA: ["n", "e", ...(isPublic ? [] : ["d", "p", "q", "dp", "dq", "qi"])],
    EC: ["x", "y", ...(isPublic ? [] : ["d"])],
    OKP: ["x", ...(isPublic ? [] : ["d"])],
  }[jwk.kty];
  if (jwk.kty === "OKP") requireOneOf(jwk.crv, "key.crv", ["Ed25519", "Ed448", "X25519", "X448"]);
  if (jwk.kty === "EC") requireOneOf(jwk.crv, "key.crv", ["P-256", "secp256k1", "P-384", "P-521"]);
  for (const name of names) requireString(jwk[name], `key.${name}`);
  const data = readJwk(jwk, !isPublic);
  if (!data) throw nativeError(TypeError, "ERR_CRYPTO_INVALID_JWK", `Invalid JWK${jwk.kty === "EC" ? " EC key" : " data"}`);
  return data;
}

/** Checks what is given now, and gives a function that reads it. */
function prepareKey(key: unknown, purpose: Purpose, readsPublic = false): () => AsymmetricKey {
  const isPrivate = purpose === "usePrivate" || purpose === "createPrivate";
  const read = (data: Uint8Array, type?: KeyEncoding, passphrase?: Uint8Array): AsymmetricKey =>
    isPrivate && !readsPublic ? readPrivateKey(data, type, passphrase) : readPublicKey(data, type, passphrase);
  const ready = (data: AsymmetricKey) => () => data;

  if (isKeyObject(key) || isCryptoKey(key)) return ready(dataOf(key, purpose));
  if (isBytes(key)) {
    const bytes = bytesOf(key, "key");
    return () => read(bytes);
  }
  if (typeof key !== "object" || key === null) throw invalidArgType("key", keyTypes(purpose === "createPrivate"), key);
  const { key: data, encoding, format } = key as KeyEncodingOptions & { key: unknown };
  if (isKeyObject(data) || isCryptoKey(data)) return ready(dataOf(data, purpose));
  if (format === "jwk") {
    requireObject(data, "key.key");
    return ready(dataOfJwk(data, !isPrivate));
  }
  if (!isBytes(data)) throw invalidArgType("key.key", keyTypes(purpose === "createPrivate"), data);
  const bytes = bytesOf(data, "key", encoding);
  const { format: parsedFormat, type, passphrase } = parseEncoding(key, undefined, isPrivate ? false : undefined);
  return () => read(bytes, parsedFormat === "der" ? type : undefined, passphrase);
}

/** With `readsPublic` a public key is only refused once it is used, as OpenSSL does for some functions. */
export const preparePrivateKey = (key: unknown, readsPublic?: boolean): (() => AsymmetricKey) =>
  prepareKey(key, "usePrivate", readsPublic);
export const preparePublicKey = (key: unknown): (() => AsymmetricKey) => prepareKey(key, "usePublic");

/** The bytes of a secret key, in any of the ways to give one. */
export function secretBytes(key: unknown, encoding?: string | null): Uint8Array {
  if (isKeyObject(key) || isCryptoKey(key)) {
    if (key.type !== "secret") throw wrongKind(key.type, "secret");
    return (isKeyObject(key) ? key[kHandle] : handleOfCryptoKey(key)).data as Uint8Array;
  }
  if (!isBytes(key)) throw invalidArgType("key", keyTypes(false), key);
  return bytesOf(key, "key", encoding);
}

export function createSecretKey(key: BinaryLike, encoding?: string): SecretKeyObject {
  if (!isBytes(key)) {
    // (Node doesn't say that it can be a string)
    throw invalidArgType("key", "an instance of ArrayBuffer, Buffer, TypedArray, or DataView", key);
  }
  return new SecretKeyObject(new KeyHandle("secret", Uint8Array.from(bytesOf(key, "key", encoding))));
}

export function createPublicKey(key: KeyInput): PublicKeyObject {
  return new PublicKeyObject(new KeyHandle("public", prepareKey(key, "createPublic")()));
}

export function createPrivateKey(key: KeyInput): PrivateKeyObject {
  return new PrivateKeyObject(new KeyHandle("private", prepareKey(key, "createPrivate")()));
}
