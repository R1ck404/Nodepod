// Hash, Hmac and hash(): Node's lib/internal/crypto/hash.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  invalidArgValue,
  nativeError,
  nodeError,
  requireInteger,
  requireString,
} from "../helpers/argument-errors.js";
import { encodingOf } from "../helpers/buffer-encodings.js";
import { withName } from "../helpers/class-names.js";
import { createMac, type Digest, findDigest, type RunningDigest } from "../helpers/crypto/digests.js";
import { opensslError, unsupported } from "../helpers/crypto/errors.js";
import { Buffer } from "./buffer.js";
import {
  type BinaryLike,
  encode,
  type Handle,
  handleClass,
  inheritsFrom,
  kHandle,
  LazyTransform,
  updateBytes,
} from "./crypto-common.js";
import { type KeyObject, secretBytes } from "./crypto-keys.js";
import type { Transform } from "./stream.js";

interface State {
  digest: Digest;
  running: RunningDigest;
  /** Once it's asked for, as it can be asked for only once. */
  result?: Uint8Array;
  /** Whether digest() gave it, so that no more data can be added. */
  isDone: boolean;
}

interface Hashing<T> extends Transform {
  update(data: string, inputEncoding?: string): T;
  update(data: ArrayBufferView): T;
  digest(): Buffer;
  digest(encoding: string): string;
  [kHandle]: Handle<State>;
}

const HashHandle = handleClass<State>("Hash");
const HmacHandle = handleClass<State>("Hmac");

export interface Hash extends Hashing<Hash> {
  copy(options?: HashOptions): Hash;
}
export interface Hmac extends Hashing<Hmac> {}

export interface HashOptions {
  outputLength?: number;
  [streamOption: string]: unknown;
}

const finalized = (): Error => nodeError(Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called");

// (OpenSSL has these only when it's told to load its old ones)
const OLD = /^(?:rsa-)?(?:md4|mdc2|whirlpool)$/i;

function start(algorithm: string, size: number | undefined): State {
  const digest = findDigest(algorithm);
  if (!digest) throw OLD.test(algorithm) ? unsupported() : new Error("Digest method not supported");
  return { digest, running: digest.create(requireSize(digest, size)), isDone: false };
}

/** Only SHAKE can give another number of bytes than it has. */
function requireSize(digest: Digest, size: number | undefined): number | undefined {
  if (size === undefined || digest.isXof || size === digest.size) return size;
  throw opensslError("030000B2", "evp", "not XOF or invalid length");
}

function finish(handle: State): Uint8Array {
  return (handle.result ??= handle.running.digest());
}

/** An encoding that isn't one gives a Buffer, as in Node. */
function shown(bytes: Uint8Array, encoding: unknown): Buffer | string {
  const known = encoding ? encodingOf(`${encoding}`) : undefined;
  return known ? known.decode(bytes) : Buffer.from(bytes);
}

export const Hash = function (this: any, algorithm: string | Handle<State>, options?: HashOptions) {
  if (!new.target) return new Hash(algorithm as string, options);
  const size = typeof options === "object" && options !== null ? options.outputLength : undefined;
  if (size !== undefined) requireInteger(size, "options.outputLength", 0, 2 ** 32 - 1);
  if (algorithm instanceof HashHandle) {
    // a copy of another one
    const { digest, running } = algorithm.state;
    const copy = running.clone();
    (copy as { outputLen?: number }).outputLen = requireSize(digest, size) ?? digest.size;
    this[kHandle] = new HashHandle({ digest, running: copy, isDone: false });
  } else {
    requireString(algorithm, "algorithm");
    this[kHandle] = new HashHandle(start(algorithm, size));
  }
  (LazyTransform as unknown as Function).call(this, options);
} as unknown as { new (algorithm: string, options?: HashOptions): Hash; (algorithm: string, options?: HashOptions): Hash };
inheritsFrom(withName("Hash", Hash), LazyTransform);

Hash.prototype.copy = function copy(this: Hash, options?: HashOptions): Hash {
  if (this[kHandle].state.isDone) throw finalized();
  return new Hash(this[kHandle] as never, options);
};

Hash.prototype._transform = function (this: Hash, chunk: unknown, encoding: string, callback: () => void): void {
  this[kHandle].state.running.update(updateBytes(chunk, encoding));
  callback();
};

Hash.prototype._flush = function (this: Hash, callback: () => void): void {
  this.push(Buffer.from(finish(this[kHandle].state)));
  callback();
};

Hash.prototype.update = function update(this: Hash, data: string | ArrayBufferView, encoding?: string): Hash {
  const handle = this[kHandle].state;
  if (handle.isDone) throw finalized();
  const bytes = updateBytes(data, encoding);
  if (handle.result) throw nodeError(Error, "ERR_CRYPTO_HASH_UPDATE_FAILED", "Hash update failed");
  handle.running.update(bytes);
  return this;
};

Hash.prototype.digest = function digest(this: Hash, encoding?: string): Buffer | string {
  const handle = this[kHandle].state;
  if (handle.isDone) throw finalized();
  const result = shown(finish(handle), encoding);
  handle.isDone = true;
  return result;
} as never;

export const Hmac = function (this: any, algorithm: string, key: BinaryLike | KeyObject, options?: { encoding?: string }) {
  if (!(this instanceof Hmac)) return new Hmac(algorithm, key, options);
  requireString(algorithm, "hmac");
  const secret = secretBytes(key, options?.encoding);
  const digest = findDigest(algorithm);
  if (!digest || digest.isXof) {
    throw nativeError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${algorithm}`);
  }
  this[kHandle] = new HmacHandle({ digest, running: createMac(digest, secret), isDone: false });
  (LazyTransform as unknown as Function).call(this, options);
} as unknown as {
  new (algorithm: string, key: BinaryLike | KeyObject, options?: object): Hmac;
  (algorithm: string, key: BinaryLike | KeyObject, options?: object): Hmac;
};
inheritsFrom(withName("Hmac", Hmac), LazyTransform);

Hmac.prototype.update = Hash.prototype.update as never;
Hmac.prototype._flush = Hash.prototype._flush;
Hmac.prototype._transform = Hash.prototype._transform;

Hmac.prototype.digest = function digest(this: Hmac, encoding?: string): Buffer | string {
  const handle = this[kHandle].state;
  // (here a second time gives nothing)
  if (handle.isDone) return encode(new Uint8Array(0), encoding);
  const result = shown(finish(handle), encoding);
  handle.isDone = true;
  return result;
} as never;

export function createHash(algorithm: string, options?: HashOptions): Hash {
  return new Hash(algorithm, options);
}

export function createHmac(algorithm: string, key: BinaryLike | KeyObject, options?: object): Hmac {
  return new Hmac(algorithm, key, options);
}

/** All at once. */
export function hash(algorithm: string, input: string | ArrayBufferView, outputEncoding = "hex"): Buffer | string {
  requireString(algorithm, "algorithm");
  if (typeof input !== "string" && !ArrayBuffer.isView(input)) {
    throw invalidArgType("input", "of type string or an instance of Buffer, TypedArray, or DataView", input);
  }
  requireString(outputEncoding, "outputEncoding");
  const isBuffer = outputEncoding.toLowerCase() === "buffer";
  if (!isBuffer && !encodingOf(outputEncoding)) throw invalidArgValue("outputEncoding", outputEncoding);
  const digest = findDigest(algorithm);
  if (!digest) throw new Error(`Digest method ${algorithm} is not supported`);
  const running = digest.create();
  running.update(updateBytes(input));
  return shown(running.digest(), isBuffer ? undefined : outputEncoding);
}
