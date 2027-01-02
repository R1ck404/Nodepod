// Sign, Verify, sign() and verify(): Node's lib/internal/crypto/sig.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  invalidArgValue,
  nativeError,
  nodeError,
  requireFunction,
  requireString,
} from "../helpers/argument-errors.js";
import { type Digest, findDigest, type RunningDigest } from "../helpers/crypto/digests.js";
import { unsupportedKeyType } from "../helpers/crypto/errors.js";
import type { AsymmetricKey } from "../helpers/crypto/key-data.js";
import {
  signHash,
  signMessage,
  signsMessages,
  type SignatureOptions,
  verifyHash,
  verifyMessage,
} from "../helpers/crypto/signatures.js";
import type { Buffer } from "./buffer.js";
import {
  type BinaryLike,
  bytesOf,
  callLater,
  encode,
  type Callback,
  type Handle,
  handleClass,
  inheritsFrom,
  integerOption,
  kHandle,
  toBuffer,
  updateBytes,
  viewOf,
} from "./crypto-common.js";
import { type KeyInput, preparePrivateKey, preparePublicKey } from "./crypto-keys.js";
import { Writable } from "./stream.js";

interface State {
  digest: Digest;
  /** Until the signature is asked for. */
  running?: RunningDigest;
}

interface Signing<T> extends Writable {
  update(data: string, inputEncoding?: string): T;
  update(data: ArrayBufferView): T;
  [kHandle]: Handle<State>;
}

export interface Sign extends Signing<Sign> {
  sign(privateKey: KeyInput): Buffer;
  sign(privateKey: KeyInput, outputEncoding: string): string;
}

export interface Verify extends Signing<Verify> {
  verify(key: KeyInput, signature: BinaryLike, signatureEncoding?: string): boolean;
}

export interface Constructor<T> {
  new (algorithm: string, options?: object): T;
  (algorithm: string, options?: object): T;
  prototype: any;
}

const invalidDigest = (name?: string): Error =>
  nativeError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", name === undefined ? "Invalid digest" : `Invalid digest: ${name}`);

const SignHandle = handleClass<State>("Sign");
const VerifyHandle = handleClass<State>("Verify");

function start(stream: Signing<unknown>, Handle: typeof SignHandle, algorithm: unknown, options?: object): void {
  requireString(algorithm, "algorithm");
  const digest = findDigest(algorithm === "dss1" || algorithm === "DSS1" ? "sha1" : algorithm);
  if (!digest) throw invalidDigest();
  stream[kHandle] = new Handle({ digest, running: digest.create() });
  (Writable as unknown as Function).call(stream, options);
}

function signatureOptions(options: unknown): SignatureOptions {
  const padding = integerOption(options, "padding");
  const saltLength = integerOption(options, "saltLength");
  const { dsaEncoding = "der" } = (typeof options === "object" ? options : {}) as { dsaEncoding?: string };
  if (dsaEncoding !== "der" && dsaEncoding !== "ieee-p1363") throw invalidArgValue("options.dsaEncoding", dsaEncoding);
  return { padding, saltLength, isP1363: dsaEncoding === "ieee-p1363" };
}

/** What was hashed, which can be asked for once. */
function finish(handle: State, key: AsymmetricKey): Uint8Array {
  const { running } = handle;
  if (!running) throw nativeError(Error, "ERR_CRYPTO_INVALID_STATE", "Not initialised");
  handle.running = undefined;
  if (signsMessages(key)) {
    throw nativeError(Error, "ERR_CRYPTO_UNSUPPORTED_OPERATION", "Unsupported crypto operation");
  }
  return running.digest();
}

/* ------------------------------------------------------------------ */
/*  In pieces                                                          */
/* ------------------------------------------------------------------ */

export const Sign = function (this: Sign, algorithm: string, options?: object) {
  if (!(this instanceof Sign)) return new Sign(algorithm, options);
  start(this, SignHandle, algorithm, options);
} as unknown as Constructor<Sign>;
inheritsFrom(Sign, Writable);

Sign.prototype._write = function (this: Sign, chunk: ArrayBufferView, encoding: string, callback: () => void): void {
  this.update(chunk as never, encoding);
  callback();
};

Sign.prototype.update = function update(this: Sign, data: unknown, encoding?: string): Sign {
  const bytes = updateBytes(data, encoding);
  const { running } = this[kHandle].state;
  if (!running) throw nativeError(Error, "ERR_CRYPTO_INVALID_STATE", "Not initialised");
  running.update(bytes);
  return this;
};

const keyRequired = (): Error => nodeError(Error, "ERR_CRYPTO_SIGN_KEY_REQUIRED", "No key provided to sign");

Sign.prototype.sign = function sign(this: Sign, options: KeyInput, encoding?: string): Buffer | string {
  if (!options) throw keyRequired();
  const readKey = preparePrivateKey(options);
  const settings = signatureOptions(options);
  const key = readKey();
  const { digest } = this[kHandle].state;
  return encode(signHash(key, digest, finish(this[kHandle].state, key), settings), encoding);
};

export const Verify = function (this: Verify, algorithm: string, options?: object) {
  if (!(this instanceof Verify)) return new Verify(algorithm, options);
  start(this, VerifyHandle, algorithm, options);
} as unknown as Constructor<Verify>;
inheritsFrom(Verify, Writable);

Verify.prototype._write = Sign.prototype._write;
Verify.prototype.update = Sign.prototype.update;

Verify.prototype.verify = function verify(
  this: Verify,
  options: KeyInput,
  signature: BinaryLike,
  signatureEncoding?: string,
): boolean {
  const readKey = preparePublicKey(options);
  const settings = signatureOptions(options);
  const bytes = bytesOf(signature, "signature", signatureEncoding);
  const key = readKey();
  const { digest } = this[kHandle].state;
  const hash = finish(this[kHandle].state, key);
  return attemptVerify(() => verifyHash(key, digest, hash, bytes, settings));
};

/** Here OpenSSL's errors mean that it isn't right, but for those of a key that can't sign at all. */
function attemptVerify(verify: () => boolean): boolean {
  try {
    return verify();
  } catch (error) {
    if ((error as { code?: string }).code === unsupportedKeyType().code) throw error;
    return false;
  }
}

export function createSign(algorithm: string, options?: object): Sign {
  return new Sign(algorithm, options);
}

export function createVerify(algorithm: string, options?: object): Verify {
  return new Verify(algorithm, options);
}

/* ------------------------------------------------------------------ */
/*  All at once                                                        */
/* ------------------------------------------------------------------ */

function oneShotDigest(algorithm: string | null | undefined): Digest | undefined {
  if (algorithm == null) return undefined;
  const digest = findDigest(algorithm);
  if (!digest) throw invalidDigest(algorithm);
  return digest;
}

export function sign(algorithm: string | null | undefined, data: BinaryLike, key: KeyInput): Buffer;
export function sign(algorithm: string | null | undefined, data: BinaryLike, key: KeyInput, callback: Callback<[Buffer]>): void;
export function sign(
  algorithm: string | null | undefined,
  data: BinaryLike,
  key: KeyInput,
  callback?: Callback<[Buffer]>,
): Buffer | void {
  if (algorithm != null) requireString(algorithm, "algorithm");
  if (callback !== undefined) requireFunction(callback, "callback");
  const given = bytesOf(data, "data");
  const message = callback ? Uint8Array.from(given) : given;
  if (!key) throw keyRequired();
  const settings = signatureOptions(key);
  const privateKey = preparePrivateKey(key)();
  const digest = oneShotDigest(algorithm);
  const work = (): Buffer => toBuffer(signMessage(privateKey, digest, message, settings));
  if (!callback) return work();
  callLater(work, (error, signature) => (error ? callback(error, undefined as never) : callback(null, signature!)));
}

export function verify(algorithm: string | null | undefined, data: BinaryLike, key: KeyInput, signature: ArrayBufferView): boolean;
export function verify(
  algorithm: string | null | undefined,
  data: BinaryLike,
  key: KeyInput,
  signature: ArrayBufferView,
  callback: Callback<[boolean]>,
): void;
export function verify(
  algorithm: string | null | undefined,
  data: BinaryLike,
  key: KeyInput,
  signature: ArrayBufferView,
  callback?: Callback<[boolean]>,
): boolean | void {
  if (algorithm != null) requireString(algorithm, "algorithm");
  if (callback !== undefined) requireFunction(callback, "callback");
  const given = bytesOf(data, "data");
  const message = callback ? Uint8Array.from(given) : given;
  if (!ArrayBuffer.isView(data) && typeof data !== "string") {
    throw invalidArgType("data", "an instance of Buffer, TypedArray, or DataView", data);
  }
  const settings = signatureOptions(key);
  if (!ArrayBuffer.isView(signature)) {
    throw invalidArgType("signature", "an instance of Buffer, TypedArray, or DataView", signature);
  }
  const bytes = viewOf(signature);
  const publicKey = preparePublicKey(key)();
  const digest = oneShotDigest(algorithm);
  const work = (): boolean => verifyMessage(publicKey, digest, message, bytes, settings);
  if (!callback) return work();
  callLater(work, (error, result) => (error ? callback(error, undefined as never) : callback(null, result!)));
}
