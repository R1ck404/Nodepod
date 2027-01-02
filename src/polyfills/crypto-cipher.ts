// Cipheriv, Decipheriv, and encryption with RSA: Node's lib/internal/crypto/cipher.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  invalidArgValue,
  nodeError,
  requireInteger,
  requireObject,
  requireString,
} from "../helpers/argument-errors.js";
import { encodingOf } from "../helpers/buffer-encodings.js";
import { withName } from "../helpers/class-names.js";
import { type CipherInfo, cipherInfo, RunningCipher } from "../helpers/crypto/ciphers.js";
import { type Digest, findDigest } from "../helpers/crypto/digests.js";
import { opensslError, unsupportedKeyType, unsupportedPadding } from "../helpers/crypto/errors.js";
import type { AsymmetricKey, RsaKey } from "../helpers/crypto/key-data.js";
import {
  applyPrivate,
  applyPublic,
  decryptOaep,
  decryptPkcs1,
  encryptOaep,
  encryptPkcs1,
  padForSigning,
  sizeOf,
  unpadSigned,
} from "../helpers/crypto/rsa.js";
import { PADDING } from "../helpers/crypto/signatures.js";
import type { Buffer } from "./buffer.js";
import {
  type BinaryLike,
  bytesOf,
  inheritsFrom,
  kHandle,
  LazyTransform,
  toBuffer,
  updateBytes,
} from "./crypto-common.js";
import { type KeyInput, type KeyObject, preparePrivateKey, preparePublicKey, secretBytes } from "./crypto-keys.js";
import type { Transform } from "./stream.js";
import { StringDecoder } from "./string_decoder.js";

/* ------------------------------------------------------------------ */
/*  Ciphers                                                            */
/* ------------------------------------------------------------------ */

withName("CipherBase", RunningCipher);

export interface CipherOptions {
  authTagLength?: number;
  encoding?: string;
  [streamOption: string]: unknown;
}

interface Ciphering extends Transform {
  update(data: ArrayBufferView): Buffer;
  update(data: string, inputEncoding?: string): Buffer;
  update(data: ArrayBufferView, inputEncoding: string | undefined, outputEncoding: string): string;
  update(data: string, inputEncoding: string | undefined, outputEncoding: string): string;
  final(): Buffer;
  final(outputEncoding: string): string;
  setAutoPadding(autoPadding?: boolean): this;
  setAAD(data: BinaryLike, options?: { plaintextLength?: number; encoding?: string }): this;
  [kHandle]: RunningCipher;
  _decoder: { encoding: string; write(bytes: Uint8Array): string; end(bytes?: Uint8Array): string } | null;
}

export interface Cipheriv extends Ciphering {
  getAuthTag(): Buffer;
}

export interface Decipheriv extends Ciphering {
  setAuthTag(tag: BinaryLike, encoding?: string): this;
}

export interface Constructor<T> {
  new (cipher: string, key: BinaryLike | KeyObject, iv: BinaryLike | null, options?: CipherOptions): T;
  (cipher: string, key: BinaryLike | KeyObject, iv: BinaryLike | null, options?: CipherOptions): T;
  prototype: any;
}

const invalidState = (operation: string): Error =>
  nodeError(Error, "ERR_CRYPTO_INVALID_STATE", `Invalid state for operation ${operation}`);

function lengthOption(options: unknown, name: string): number {
  const value = (options as Record<string, unknown> | undefined | null)?.[name];
  if (value == null) return -1;
  if ((value as number) >>> 0 !== value) throw invalidArgValue(`options.${name}`, value);
  return value as number;
}

function encodingOption(options: unknown): string | undefined {
  const value = (options as CipherOptions | undefined | null)?.encoding;
  if (value != null) requireString(value, "options.encoding");
  return value;
}

function start(
  stream: Ciphering,
  isEncrypting: boolean,
  cipher: string,
  key: BinaryLike | KeyObject,
  iv: BinaryLike | null,
  options?: CipherOptions,
): void {
  requireString(cipher, "cipher");
  const secret = secretBytes(key, encodingOption(options));
  const start = iv === null ? null : bytesOf(iv, "iv");
  stream[kHandle] = new RunningCipher(cipher, secret, start, isEncrypting, lengthOption(options, "authTagLength"));
  stream._decoder = null;
  (LazyTransform as unknown as Function).call(stream, options);
}

/** As text, where a character can be in two pieces. */
function decode(stream: Ciphering, bytes: Uint8Array, encoding: string | undefined, isLast: boolean): Buffer | string {
  if (!encoding || encoding === "buffer") return toBuffer(bytes);
  const decoder = (stream._decoder ??= new (StringDecoder as any)(encoding) as NonNullable<Ciphering["_decoder"]>);
  if (decoder.encoding !== encodingOf(encoding)?.name) {
    if (!encodingOf(encoding)) throw nodeError(TypeError, "ERR_UNKNOWN_ENCODING", `Unknown encoding: ${encoding}`);
    throw nodeError(Error, "ERR_INTERNAL_ASSERTION", "Cannot change encoding");
  }
  return isLast ? decoder.end(bytes) : decoder.write(bytes);
}

const methods = {
  _transform(this: Ciphering, chunk: unknown, encoding: string, callback: () => void): void {
    this.push(toBuffer(this[kHandle].update(updateBytes(chunk, encoding))));
    callback();
  },

  _flush(this: Ciphering, callback: (error?: Error) => void): void {
    try {
      this.push(toBuffer(this[kHandle].final()));
    } catch (error) {
      callback(error as Error);
      return;
    }
    callback();
  },

  update(this: Ciphering, data: unknown, inputEncoding?: string, outputEncoding?: string): Buffer | string {
    return decode(this, this[kHandle].update(updateBytes(data, inputEncoding)), outputEncoding, false);
  },

  final(this: Ciphering, outputEncoding?: string): Buffer | string {
    return decode(this, this[kHandle].final(), outputEncoding, true);
  },

  setAutoPadding(this: Ciphering, autoPadding?: boolean): Ciphering {
    if (!this[kHandle].setAutoPadding(!!autoPadding)) throw invalidState("setAutoPadding");
    return this;
  },

  setAAD(this: Ciphering, data: BinaryLike, options?: { plaintextLength?: number; encoding?: string }): Ciphering {
    const encoding = encodingOption(options);
    const length = lengthOption(options, "plaintextLength");
    if (!this[kHandle].setAAD(bytesOf(data, "aadbuf", encoding), length)) throw invalidState("setAAD");
    return this;
  },
};

export const Cipheriv = function (this: Cipheriv, cipher: string, key: any, iv: any, options?: CipherOptions) {
  if (!(this instanceof Cipheriv)) return new Cipheriv(cipher, key, iv, options);
  start(this, true, cipher, key, iv, options);
} as unknown as Constructor<Cipheriv>;
inheritsFrom(Cipheriv, LazyTransform);
Object.assign(Cipheriv.prototype, methods, {
  getAuthTag(this: Cipheriv): Buffer {
    const tag = this[kHandle].getAuthTag();
    if (!tag) throw invalidState("getAuthTag");
    return toBuffer(Uint8Array.from(tag));
  },
});

export const Decipheriv = function (this: Decipheriv, cipher: string, key: any, iv: any, options?: CipherOptions) {
  if (!(this instanceof Decipheriv)) return new Decipheriv(cipher, key, iv, options);
  start(this, false, cipher, key, iv, options);
} as unknown as Constructor<Decipheriv>;
inheritsFrom(Decipheriv, LazyTransform);
Object.assign(Decipheriv.prototype, methods, {
  setAuthTag(this: Decipheriv, tag: BinaryLike, encoding?: string): Decipheriv {
    if (!this[kHandle].setAuthTag(bytesOf(tag, "buffer", encoding))) throw invalidState("setAuthTag");
    return this;
  },
});

export function createCipheriv(
  cipher: string,
  key: BinaryLike | KeyObject,
  iv: BinaryLike | null,
  options?: CipherOptions,
): Cipheriv {
  return new Cipheriv(cipher, key, iv, options);
}

export function createDecipheriv(
  cipher: string,
  key: BinaryLike | KeyObject,
  iv: BinaryLike | null,
  options?: CipherOptions,
): Decipheriv {
  return new Decipheriv(cipher, key, iv, options);
}

export function getCipherInfo(
  nameOrNid: string | number,
  options?: { keyLength?: number; ivLength?: number },
): CipherInfo | undefined {
  if (typeof nameOrNid !== "string" && typeof nameOrNid !== "number") {
    throw invalidArgType("nameOrNid", "one of type string or number", nameOrNid);
  }
  const requireInt32 = (value: unknown, name: string): void => requireInteger(value, name, -(2 ** 31), 2 ** 31 - 1);
  if (typeof nameOrNid === "number") requireInt32(nameOrNid, "nameOrNid");
  if (options !== undefined) {
    requireObject(options, "options");
    for (const name of ["keyLength", "ivLength"] as const) {
      if (options[name] !== undefined) requireInt32(options[name], `options.${name}`);
    }
  }
  return cipherInfo(nameOrNid, options?.keyLength, options?.ivLength);
}

/* ------------------------------------------------------------------ */
/*  RSA                                                                */
/* ------------------------------------------------------------------ */

export interface RsaOptions {
  padding?: number;
  oaepHash?: string;
  oaepLabel?: BinaryLike;
  encoding?: string;
}

interface Padding {
  mode: number;
  digest: Digest;
  label: Uint8Array;
}

type Operation = (key: RsaKey, data: Uint8Array, padding: Padding) => Uint8Array;

function rsaFunction(operation: Operation, isPrivate: boolean, defaultPadding: number) {
  return (options: KeyInput & RsaOptions, buffer: BinaryLike): Buffer => {
    const readKey = isPrivate ? preparePrivateKey(options, true) : preparePublicKey(options);
    const { oaepHash, oaepLabel, encoding } = options;
    const mode = options.padding || defaultPadding;
    if (oaepHash !== undefined) requireString(oaepHash, "key.oaepHash");
    const label = oaepLabel === undefined ? new Uint8Array(0) : bytesOf(oaepLabel, "key.oaepLabel", encoding);
    const data = bytesOf(buffer, "buffer", encoding);
    const key = requireRsa(readKey());
    const digest = findDigest(oaepHash ?? "sha1");
    if (!digest) {
      throw Object.assign(new Error("Invalid digest used"), { code: "ERR_OSSL_EVP_INVALID_DIGEST" });
    }
    if (isPrivate && !key.private) throw opensslError("020000B3", "rsa", "missing private key");
    return toBuffer(operation(key, data, { mode, digest, label }));
  };
}

function requireRsa(key: AsymmetricKey): RsaKey {
  if (key.type === "rsa") return key;
  if (key.type !== "rsa-pss") throw unsupportedKeyType();
  throw opensslError("1C8000B2", "provider", "operation not supported for this keytype");
}

const unknownPadding = (): Error => opensslError("02000076", "rsa", "unknown padding type");

/** Without padding the data has to be as long as the key. */
function requireFullSize(key: RsaKey, data: Uint8Array): void {
  const size = sizeOf(key.public);
  if (data.length < size) throw opensslError("0200007A", "rsa", "data too small for key size");
  if (data.length > size) throw opensslError("0200006E", "rsa", "data too large for key size");
}

function requireFit(key: RsaKey, data: Uint8Array): void {
  if (data.length > sizeOf(key.public)) throw opensslError("0200006C", "rsa", "data greater than mod len");
}

export const publicEncrypt = rsaFunction(
  (key, data, { mode, digest, label }) => {
    if (mode === PADDING.oaep) return encryptOaep(key.public, digest, digest, label, data);
    if (mode === PADDING.pkcs1) return encryptPkcs1(key.public, data);
    if (mode !== PADDING.none) throw unknownPadding();
    requireFullSize(key, data);
    return applyPublic(key.public, data);
  },
  false,
  PADDING.oaep,
);

export const privateDecrypt = rsaFunction(
  (key, data, { mode, digest, label }) => {
    if (mode !== PADDING.oaep && mode !== PADDING.pkcs1 && mode !== PADDING.none) throw unknownPadding();
    requireFit(key, data);
    if (mode === PADDING.oaep) return decryptOaep(key.private!, digest, digest, label, data);
    if (mode === PADDING.pkcs1) return decryptPkcs1(key.private!, findDigest("sha256")!, data);
    return applyPrivate(key.private!, data);
  },
  true,
  PADDING.oaep,
);

/** These two are signatures, though without a digest. */
function requireSigningPadding(mode: number): void {
  if (mode === PADDING.x931) throw opensslError("1C8000AA", "provider", "invalid x931 digest");
  if (mode !== PADDING.pkcs1 && mode !== PADDING.none) throw unsupportedPadding();
}

export const privateEncrypt = rsaFunction(
  (key, data, { mode }) => {
    requireSigningPadding(mode);
    if (mode === PADDING.pkcs1) return applyPrivate(key.private!, padForSigning(key.public, data));
    requireFullSize(key, data);
    return applyPrivate(key.private!, data);
  },
  true,
  PADDING.pkcs1,
);

export const publicDecrypt = rsaFunction(
  (key, data, { mode }) => {
    requireSigningPadding(mode);
    requireFit(key, data);
    const plain = applyPublic(key.public, data);
    return mode === PADDING.pkcs1 ? unpadSigned(plain) : plain;
  },
  false,
  PADDING.pkcs1,
);
