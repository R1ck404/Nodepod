// Keys from passwords and other keys: Node's lib/internal/crypto/hkdf.js,
// pbkdf2.js and scrypt.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import { hkdf as nobleHkdf } from "@noble/hashes/hkdf";
import { scrypt as nobleScrypt } from "@noble/hashes/scrypt";
import {
  invalidArgType,
  nativeError,
  nodeError,
  outOfRange,
  requireFunction,
  requireInteger,
  requireString,
} from "../helpers/argument-errors.js";
import { type Digest, findDigest, nobleHash } from "../helpers/crypto/digests.js";
import { derivePbkdf2 } from "../helpers/crypto/key-encryption.js";
import type { Buffer } from "./buffer.js";
import { type BinaryLike, bytesOf, callAfter, type Callback, callLater, isBuffer, toBuffer } from "./crypto-common.js";
import { isKeyObject, type KeyObject, secretBytes } from "./crypto-keys.js";

const INT32_MAX = 2 ** 31 - 1;

function requireDigest(name: string): Digest {
  const digest = findDigest(name);
  if (!digest) throw nativeError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${name}`);
  return digest;
}

const failed = (): Error => new Error("Deriving bits failed");
/** The bytes, as the caller may change theirs before the work begins. */
const copyOf = (value: unknown, name: string): Uint8Array => Uint8Array.from(bytesOf(value, name));

/* ------------------------------------------------------------------ */
/*  HKDF                                                               */
/* ------------------------------------------------------------------ */

function hkdfInput(value: unknown, name: string, isKey = false): Uint8Array {
  if (isKey && isKeyObject(value)) return secretBytes(value);
  if (typeof value === "string" || ArrayBuffer.isView(value) || isBuffer(value)) return copyOf(value, name);
  const classes = "ArrayBuffer, TypedArray, DataView, or Buffer";
  throw invalidArgType(name, `of type string or an instance of ${isKey ? "SecretKeyObject, " : ""}${classes}`, value);
}

function prepareHkdf(
  name: string,
  ikm: BinaryLike | KeyObject,
  salt: BinaryLike,
  info: BinaryLike,
  length: number,
  isReady: () => void = () => {},
): () => ArrayBuffer {
  requireString(name, "digest");
  const key = hkdfInput(ikm, "ikm", true);
  const saltBytes = hkdfInput(salt, "salt");
  const infoBytes = hkdfInput(info, "info");
  requireInteger(length, "length", 0);
  if (infoBytes.length > 1024) throw outOfRange("info", "must not contain more than 1024 bytes", infoBytes.length);
  isReady();
  const digest = requireDigest(name);
  if (length > digest.size * 255) throw nativeError(RangeError, "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length");
  return () => {
    if (length === 0 || digest.isXof) throw failed();
    return nobleHkdf(nobleHash(digest) as never, key, saltBytes, infoBytes, length).slice().buffer as ArrayBuffer;
  };
}

export function hkdfSync(
  digest: string,
  ikm: BinaryLike | KeyObject,
  salt: BinaryLike,
  info: BinaryLike,
  length: number,
): ArrayBuffer {
  return prepareHkdf(digest, ikm, salt, info, length)();
}

export function hkdf(
  digest: string,
  ikm: BinaryLike | KeyObject,
  salt: BinaryLike,
  info: BinaryLike,
  length: number,
  callback: Callback<[ArrayBuffer]>,
): void {
  const derive = prepareHkdf(digest, ikm, salt, info, length, () => requireFunction(callback, "callback"));
  callLater(derive, callback as never);
}

/* ------------------------------------------------------------------ */
/*  PBKDF2                                                             */
/* ------------------------------------------------------------------ */

interface Pbkdf2Input {
  password: Uint8Array;
  salt: Uint8Array;
  rounds: number;
  length: number;
  digest: Digest;
}

function checkPbkdf2(
  password: BinaryLike,
  salt: BinaryLike,
  iterations: number,
  keylen: number,
  name: string,
  isReady: () => void = () => {},
): Pbkdf2Input {
  requireString(name, "digest");
  const input = { password: copyOf(password, "password"), salt: copyOf(salt, "salt") };
  requireInteger(iterations, "iterations", 1, INT32_MAX);
  requireInteger(keylen, "keylen", 0, INT32_MAX);
  isReady();
  return { ...input, rounds: iterations, length: keylen, digest: requireDigest(name) };
}

function runPbkdf2({ password, salt, rounds, length, digest }: Pbkdf2Input): Buffer {
  if (length === 0 || digest.isXof) throw failed();
  return toBuffer(derivePbkdf2(digest, password, salt, rounds, length));
}

const WEB_NAMES: Record<string, string> = { sha1: "SHA-1", sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" };

/** That of the browser is a lot faster, and works while the program does something else. */
async function runWebPbkdf2(input: Pbkdf2Input): Promise<Buffer> {
  const { password, salt, rounds, length, digest } = input;
  try {
    const key = await crypto.subtle.importKey("raw", password as BufferSource, "PBKDF2", false, ["deriveBits"]);
    const algorithm = { name: "PBKDF2", salt: salt as BufferSource, iterations: rounds, hash: WEB_NAMES[digest.name] };
    return toBuffer(new Uint8Array(await crypto.subtle.deriveBits(algorithm, key, length * 8)));
  } catch {
    return runPbkdf2(input);
  }
}

export function pbkdf2Sync(
  password: BinaryLike,
  salt: BinaryLike,
  iterations: number,
  keylen: number,
  digest: string,
): Buffer {
  return runPbkdf2(checkPbkdf2(password, salt, iterations, keylen, digest));
}

export function pbkdf2(
  password: BinaryLike,
  salt: BinaryLike,
  iterations: number,
  keylen: number,
  digest: string,
  callback: Callback<[Buffer]>,
): void {
  if (typeof digest === "function") [digest, callback] = [undefined as never, digest];
  const input = checkPbkdf2(password, salt, iterations, keylen, digest, () => requireFunction(callback, "callback"));
  const canUseWeb = input.length > 0 && Object.hasOwn(WEB_NAMES, input.digest.name) && globalThis.crypto?.subtle;
  if (canUseWeb) callAfter(runWebPbkdf2(input), callback as never);
  else callLater(() => runPbkdf2(input), callback as never);
}

/* ------------------------------------------------------------------ */
/*  scrypt                                                             */
/* ------------------------------------------------------------------ */

export interface ScryptOptions {
  N?: number;
  cost?: number;
  r?: number;
  blockSize?: number;
  p?: number;
  parallelization?: number;
  maxmem?: number;
}

const DEFAULTS = { N: 16384, r: 8, p: 1, maxmem: 32 << 20 };
const OTHER_NAMES = { N: "cost", r: "blockSize", p: "parallelization" } as const;

function scryptParameters(options: ScryptOptions | undefined | null): typeof DEFAULTS {
  const found = { ...DEFAULTS };
  if (!options) return found;
  for (const name of ["N", "r", "p"] as const) {
    const other = OTHER_NAMES[name];
    for (const key of [name, other]) {
      const value = options[key];
      if (value === undefined) continue;
      if (key === other && options[name] !== undefined) {
        throw nodeError(Error, "ERR_CRYPTO_SCRYPT_INVALID_PARAMETER", "Invalid scrypt parameter");
      }
      requireInteger(value, key, 0, 2 ** 32 - 1);
      found[name] = value || DEFAULTS[name];
    }
  }
  if (options.maxmem !== undefined) {
    requireInteger(options.maxmem, "maxmem", 0);
    found.maxmem = options.maxmem || DEFAULTS.maxmem;
  }
  return found;
}

function prepareScrypt(
  password: BinaryLike,
  salt: BinaryLike,
  keylen: number,
  options: ScryptOptions | undefined | null,
  isReady: () => void = () => {},
): () => Buffer {
  const passwordBytes = copyOf(password, "password");
  const saltBytes = copyOf(salt, "salt");
  requireInteger(keylen, "keylen", 0, INT32_MAX);
  const { N, r, p, maxmem } = scryptParameters(options);
  isReady();
  const invalid = (reason = ""): Error =>
    nativeError(RangeError, "ERR_CRYPTO_INVALID_SCRYPT_PARAMS", `Invalid scrypt params${reason}`);
  if (N < 2 || !Number.isInteger(Math.log2(N))) throw invalid();
  const memory = 128 * r * (N + 2 + p);
  if (128 * r * p > INT32_MAX || Math.log2(N) >= 16 * r || memory > maxmem) {
    throw invalid(": error:030000AC:digital envelope routines::memory limit exceeded");
  }
  return () =>
    keylen === 0
      ? toBuffer(new Uint8Array(0))
      : toBuffer(nobleScrypt(passwordBytes, saltBytes, { N, r, p, dkLen: keylen, maxmem: memory + 1024 }));
}

export function scryptSync(
  password: BinaryLike,
  salt: BinaryLike,
  keylen: number,
  options?: ScryptOptions,
): Buffer {
  return prepareScrypt(password, salt, keylen, options)();
}

export function scrypt(password: BinaryLike, salt: BinaryLike, keylen: number, callback: Callback<[Buffer]>): void;
export function scrypt(
  password: BinaryLike,
  salt: BinaryLike,
  keylen: number,
  options: ScryptOptions,
  callback: Callback<[Buffer]>,
): void;
export function scrypt(password: BinaryLike, salt: BinaryLike, keylen: number, ...rest: unknown[]): void {
  const [options, callback] = rest.length > 1 && rest[1] !== undefined ? rest : [undefined, rest[0]];
  const derive = prepareScrypt(password, salt, keylen, options as ScryptOptions, () =>
    requireFunction(callback, "callback"),
  );
  callLater(derive, callback as never);
}
