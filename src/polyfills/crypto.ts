// node:crypto. Its parts are in the crypto-*.ts files next to this one, and the
// ciphers, digests, keys and curves themselves in helpers/crypto.

import { CRYPTO_CONSTANTS } from "../constants/system.js";
import { nativeError, nodeError, requireNumber, requireString } from "../helpers/argument-errors.js";
import { isSame } from "../helpers/crypto/cipher-modes.js";
import { cipherNames } from "../helpers/crypto/ciphers.js";
import { CURVE_NAMES } from "../helpers/crypto/curves.js";
import { DIGEST_NAMES } from "../helpers/crypto/digests.js";
import {
  Cipheriv,
  createCipheriv,
  createDecipheriv,
  Decipheriv,
  getCipherInfo,
  privateDecrypt,
  privateEncrypt,
  publicDecrypt,
  publicEncrypt,
} from "./crypto-cipher.js";
import { type Bytes, isBuffer, viewOf } from "./crypto-common.js";
import {
  createDiffieHellman,
  createDiffieHellmanGroup,
  createECDH,
  DiffieHellman,
  diffieHellman,
  DiffieHellmanGroup,
  ECDH,
} from "./crypto-dh.js";
import { createHash, createHmac, Hash, hash, Hmac } from "./crypto-hash.js";
import { hkdf, hkdfSync, pbkdf2, pbkdf2Sync, scrypt, scryptSync } from "./crypto-kdf.js";
import { generateKey, generateKeyPair, generateKeyPairSync, generateKeySync } from "./crypto-keygen.js";
import { createPrivateKey, createPublicKey, createSecretKey, KeyObject } from "./crypto-keys.js";
import {
  checkPrime,
  checkPrimeSync,
  generatePrime,
  generatePrimeSync,
  getRandomValues,
  randomBytes,
  randomFill,
  randomFillSync,
  randomInt,
  randomUUID,
} from "./crypto-random.js";
import { createSign, createVerify, Sign, sign, Verify, verify } from "./crypto-sign.js";
import { Certificate, X509Certificate } from "./crypto-x509.js";
import { deprecate } from "./util.js";

const getCiphers = (): string[] => cipherNames();
const getHashes = (): string[] => [...DIGEST_NAMES];
const getCurves = (): string[] => [...CURVE_NAMES];

function timingSafeEqual(buf1: Bytes, buf2: Bytes): boolean {
  const [a, b] = [buf1, buf2].map((value, i) => {
    if (isBuffer(value) || ArrayBuffer.isView(value)) return viewOf(value);
    throw nativeError(
      TypeError,
      "ERR_INVALID_ARG_TYPE",
      `The "buf${i + 1}" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.`,
    );
  });
  if (a.length !== b.length) {
    throw nativeError(
      RangeError,
      "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
      "Input buffers must have the same byte length",
    );
  }
  return isSame(a, b);
}

function setEngine(id: string, flags?: number): void {
  requireString(id, "id");
  if (flags) requireNumber(flags, "flags");
  throw nodeError(Error, "ERR_CRYPTO_ENGINE_UNKNOWN", `Engine "${id}" was not found`);
}

function getFips(): number {
  return 0;
}

function setFips(isOn: unknown): void {
  if (isOn) throw nativeError(Error, "ERR_CRYPTO_FIPS_UNAVAILABLE", "Cannot set FIPS mode in a non-FIPS build.");
}

function secureHeapUsed(): Record<string, number> {
  return { total: 0, used: 0, utilization: 0, min: 0 };
}

const cryptoModule = {
  checkPrime,
  checkPrimeSync,
  createCipheriv,
  createDecipheriv,
  createDiffieHellman,
  createDiffieHellmanGroup,
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  createSecretKey,
  createSign,
  createVerify,
  diffieHellman,
  generatePrime,
  generatePrimeSync,
  getCiphers,
  getCipherInfo,
  getCurves,
  getDiffieHellman: createDiffieHellmanGroup,
  getHashes,
  hkdf,
  hkdfSync,
  pbkdf2,
  pbkdf2Sync,
  generateKeyPair,
  generateKeyPairSync,
  generateKey,
  generateKeySync,
  privateDecrypt,
  privateEncrypt,
  publicDecrypt,
  publicEncrypt,
  randomBytes,
  randomFill,
  randomFillSync,
  randomInt,
  randomUUID,
  scrypt,
  scryptSync,
  sign,
  setEngine,
  timingSafeEqual,
  getFips,
  setFips,
  verify,
  hash,

  Certificate,
  // (gone since Node 22, but still on its list)
  Cipher: undefined,
  Cipheriv,
  Decipher: undefined,
  Decipheriv,
  DiffieHellman,
  DiffieHellmanGroup,
  ECDH,
  Hash: deprecate(Hash, "crypto.Hash constructor is deprecated.", "DEP0179"),
  Hmac: deprecate(Hmac, "crypto.Hmac constructor is deprecated.", "DEP0181"),
  KeyObject,
  Sign,
  Verify,
  X509Certificate,
  secureHeapUsed,
};

const hidden = { value: randomBytes, writable: true, configurable: true };

export default Object.defineProperties(cryptoModule, {
  fips: { get: getFips, set: setFips },
  constants: { value: CRYPTO_CONSTANTS, enumerable: true },
  webcrypto: { get: () => globalThis.crypto, enumerable: true },
  subtle: { get: () => globalThis.crypto.subtle, enumerable: true },
  getRandomValues: { value: getRandomValues, enumerable: true },
  prng: hidden,
  pseudoRandomBytes: hidden,
  rng: hidden,
});
