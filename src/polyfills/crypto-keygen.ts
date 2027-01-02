// generateKeyPair(), generateKey() and the same that wait: Node's
// lib/internal/crypto/keygen.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  invalidArgValue,
  nativeError,
  nodeError,
  requireFunction,
  requireInteger,
  requireObject,
  requireString,
} from "../helpers/argument-errors.js";
import { cipherInfo } from "../helpers/crypto/ciphers.js";
import { findCurve, type FixedCurve } from "../helpers/crypto/curves.js";
import { findGroup } from "../helpers/crypto/diffie-hellman.js";
import { type Digest, findDigest } from "../helpers/crypto/digests.js";
import type { AsymmetricKey, Jwk, PssLimits, RsaKey } from "../helpers/crypto/key-data.js";
import {
  newDhKey,
  newDhKeyOfSize,
  newDsaKey,
  newEcKey,
  newFixedCurveKey,
  newRsaKey,
  newWebRsaKey,
  withPssLimits,
} from "../helpers/crypto/key-generation.js";
import { randomBytes, toNumber } from "../helpers/crypto/numbers.js";
import { nameResults } from "../helpers/promisify-results.js";
import type { Buffer } from "./buffer.js";
import { callAfter, type Callback, callLater, viewOf } from "./crypto-common.js";
import {
  exportKey,
  KeyHandle,
  type ParsedEncoding,
  parsePrivateEncoding,
  parsePublicEncoding,
  PrivateKeyObject,
  PublicKeyObject,
  SecretKeyObject,
} from "./crypto-keys.js";

const UINT32_MAX = 2 ** 32 - 1;
const INT32_MAX = 2 ** 31 - 1;

/** What makes a key: now, or in a way that takes less time but can't be waited for. */
interface Maker {
  make(): AsymmetricKey;
  makeLater?(): Promise<AsymmetricKey>;
}

type Options = Record<string, any>;

const required = (options: unknown): Options => {
  requireObject(options, "options");
  return options as Options;
};

/* ------------------------------------------------------------------ */
/*  Pairs                                                              */
/* ------------------------------------------------------------------ */

function deprecatedOption(options: Options, name: string): string | undefined {
  const value = options[name];
  const other = options[`${name}Algorithm`];
  if (value === undefined) return other;
  globalThis.process?.emitWarning?.(
    `"options.${name}" is deprecated, use "options.${name}Algorithm" instead.`,
    "DeprecationWarning",
    "DEP0154",
  );
  requireString(value, `options.${name}`);
  if (other && value !== other) throw invalidArgValue(`options.${name}`, value);
  return other || value;
}

function pssLimits(options: Options): PssLimits | undefined {
  const { saltLength, hashAlgorithm, mgf1HashAlgorithm } = options;
  if (saltLength !== undefined) requireInteger(saltLength, "options.saltLength", 0, INT32_MAX);
  if (hashAlgorithm !== undefined) requireString(hashAlgorithm, "options.hashAlgorithm");
  if (mgf1HashAlgorithm !== undefined) requireString(mgf1HashAlgorithm, "options.mgf1HashAlgorithm");
  const name = deprecatedOption(options, "hash");
  const maskName = deprecatedOption(options, "mgf1Hash");
  const requireDigest = (given: string, kind: string): Digest => {
    const digest = findDigest(given);
    if (!digest) throw nativeError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid ${kind}: ${given}`);
    return digest;
  };
  const digest = name === undefined ? undefined : requireDigest(name, "digest");
  const maskDigest = maskName === undefined ? undefined : requireDigest(maskName, "MGF1 digest");
  if (!digest && !maskDigest && saltLength === undefined) return undefined;
  const used = digest ?? findDigest("sha1")!;
  return { digest: used, maskDigest: maskDigest ?? used, saltLength: saltLength ?? used.size };
}

function prepareRsa(type: "rsa" | "rsa-pss", options: Options): Maker {
  const { modulusLength, publicExponent } = options;
  requireInteger(modulusLength, "options.modulusLength", 0, UINT32_MAX);
  if (publicExponent != null) requireInteger(publicExponent, "options.publicExponent", 0, UINT32_MAX);
  const limits = type === "rsa-pss" ? pssLimits(options) : undefined;
  const finish = (key: RsaKey): RsaKey => (type === "rsa" ? key : withPssLimits(key, limits));
  const exponent = publicExponent ?? 0x10001;
  return {
    make: () => finish(newRsaKey(modulusLength, exponent)),
    makeLater: async () => finish(await newWebRsaKey(modulusLength, exponent)),
  };
}

function prepareDsa({ modulusLength, divisorLength }: Options): Maker {
  requireInteger(modulusLength, "options.modulusLength", 0, UINT32_MAX);
  if (divisorLength != null) requireInteger(divisorLength, "options.divisorLength", 0, INT32_MAX);
  return { make: () => newDsaKey(modulusLength, divisorLength ?? undefined) };
}

function prepareEc({ namedCurve, paramEncoding }: Options): Maker {
  requireString(namedCurve, "options.namedCurve");
  if (paramEncoding != null && paramEncoding !== "named" && paramEncoding !== "explicit") {
    throw invalidArgValue("options.paramEncoding", paramEncoding);
  }
  // (these are curves too, for OpenSSL)
  if (/^(ED|X)(25519|448)$/.test(namedCurve)) {
    return { make: () => newFixedCurveKey(namedCurve.toLowerCase() as FixedCurve) };
  }
  const curve = findCurve(namedCurve);
  if (!curve) throw nativeError(TypeError, "ERR_CRYPTO_INVALID_CURVE", "Invalid EC curve name");
  return { make: () => newEcKey(curve, paramEncoding === "explicit") };
}

function prepareDh({ group, primeLength, prime, generator }: Options): Maker {
  const exclude = (name: string, others: Options): void => {
    for (const other of Object.keys(others)) {
      if (others[other] == null) continue;
      throw nodeError(
        TypeError,
        "ERR_INCOMPATIBLE_OPTION_PAIR",
        `Option "${name}" cannot be used in combination with option "${other}"`,
      );
    }
  };
  if (group != null) {
    exclude("group", { prime, primeLength, generator });
    requireString(group, "options.group");
    const known = findGroup(group);
    if (!known) throw nativeError(Error, "ERR_CRYPTO_UNKNOWN_DH_GROUP", "Unknown DH group");
    return { make: () => newDhKey(known) };
  }
  if (prime != null) {
    exclude("prime", { primeLength });
    if (!ArrayBuffer.isView(prime)) {
      throw invalidArgType("options.prime", "an instance of Buffer, TypedArray, or DataView", prime);
    }
  } else if (primeLength != null) requireInteger(primeLength, "options.primeLength", 0, INT32_MAX);
  else {
    throw nodeError(
      TypeError,
      "ERR_MISSING_OPTION",
      "At least one of the group, prime, or primeLength options is required",
    );
  }
  if (generator != null) requireInteger(generator, "options.generator", 0, INT32_MAX);
  const g = generator ?? 2;
  if (prime == null) return { make: () => newDhKeyOfSize(primeLength, g) };
  const p = toNumber(viewOf(prime));
  return { make: () => newDhKey({ p, g: BigInt(g) }) };
}

function prepareKey(type: string, options: unknown): Maker {
  switch (type) {
    case "rsa":
    case "rsa-pss":
      return prepareRsa(type, required(options));
    case "dsa":
      return prepareDsa(required(options));
    case "ec":
      return prepareEc(required(options));
    case "ed25519":
    case "ed448":
    case "x25519":
    case "x448":
      return { make: () => newFixedCurveKey(type) };
    case "dh":
      return prepareDh(required(options));
    default:
      throw invalidArgValue("type", type, "must be a supported key type");
  }
}

type KeyResult = PublicKeyObject | PrivateKeyObject | Buffer | string | Jwk;

interface KeyPair {
  publicKey: KeyResult;
  privateKey: KeyResult;
}

/** Makes the results, in the forms that are asked for, out of a key. */
function prepareResults(type: string, options: Options = {}): (key: AsymmetricKey) => KeyPair {
  const { publicKeyEncoding, privateKeyEncoding } = options;
  const parse = (
    value: unknown,
    name: string,
    read: (value: unknown, keyType: string, parent: string) => ParsedEncoding,
  ): ParsedEncoding | undefined => {
    if (value == null) return undefined;
    if (typeof value !== "object") throw invalidArgValue(`options.${name}`, value);
    return read(value, type, name);
  };
  const publicForm = parse(publicKeyEncoding, "publicKeyEncoding", parsePublicEncoding);
  const privateForm = parse(privateKeyEncoding, "privateKeyEncoding", parsePrivateEncoding);
  return (key) => ({
    publicKey: publicForm
      ? exportKey(key, "public", publicForm)
      : new PublicKeyObject(new KeyHandle("public", { ...key, private: undefined })),
    privateKey: privateForm ? exportKey(key, "private", privateForm) : new PrivateKeyObject(new KeyHandle("private", key)),
  });
}

function preparePair(type: string, options: unknown): { maker: Maker; results: (key: AsymmetricKey) => KeyPair } {
  requireString(type, "type");
  const results = prepareResults(type, options as Options);
  if (options !== undefined) requireObject(options, "options");
  const maker = prepareKey(type, options);
  const cipher = (options as Options | undefined)?.privateKeyEncoding?.cipher;
  if (cipher != null && !cipherInfo(cipher)) throw nativeError(Error, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
  return { maker, results };
}

export function generateKeyPairSync(type: string, options?: Options): KeyPair {
  const { maker, results } = preparePair(type, options);
  return results(maker.make());
}

type PairCallback = Callback<[KeyResult, KeyResult]>;

export function generateKeyPair(type: string, callback: PairCallback): void;
export function generateKeyPair(type: string, options: Options | undefined, callback: PairCallback): void;
export function generateKeyPair(type: string, options: unknown, callback?: unknown): void {
  if (typeof options === "function") [options, callback] = [undefined, options];
  requireFunction(callback, "callback");
  const { maker, results } = preparePair(type, options);
  const done = (error: Error | null, pair?: KeyPair): void =>
    error ? callback(error) : callback(null, pair!.publicKey, pair!.privateKey);
  if (maker.makeLater) callAfter(maker.makeLater().then(results), done);
  else callLater(() => results(maker.make()), done);
}
nameResults(generateKeyPair, ["publicKey", "privateKey"]);

/* ------------------------------------------------------------------ */
/*  Secrets                                                            */
/* ------------------------------------------------------------------ */

function prepareSecret(type: string, options: { length: number }): () => SecretKeyObject {
  requireString(type, "type");
  const { length } = required(options);
  if (type === "hmac") requireInteger(length, "options.length", 8, INT32_MAX);
  else if (type !== "aes") throw invalidArgValue("type", type, "must be a supported key type");
  else if (length !== 128 && length !== 192 && length !== 256) {
    throw invalidArgValue("options.length", length, "must be one of: 128, 192, 256");
  }
  return () => new SecretKeyObject(new KeyHandle("secret", randomBytes(Math.floor(length / 8))));
}

export function generateKeySync(type: "hmac" | "aes", options: { length: number }): SecretKeyObject {
  return prepareSecret(type, options)();
}

export function generateKey(
  type: "hmac" | "aes",
  options: { length: number },
  callback: Callback<[SecretKeyObject]>,
): void {
  if (typeof options === "function") [options, callback] = [undefined as never, options as never];
  requireFunction(callback, "callback");
  callLater(prepareSecret(type, options), callback as never);
}
