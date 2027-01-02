// New keys of every kind.

import { type Curve, FIXED_CURVES, type FixedCurve, newScalar, publicKeyOf, publicPoint } from "./curves.js";
import { type Group, MAX_BITS, MIN_BITS, makeGroup, newPrivateNumber } from "./diffie-hellman.js";
import type { DhKey, DsaKey, EcKey, FixedCurveKey, PssLimits, RsaKey } from "./key-data.js";
import { readPrivateKey } from "./key-data.js";
import { bitLength, makePrime, power, randomBelow, randomBytes } from "./numbers.js";
import { generateRsa } from "./rsa.js";

// (errors of OpenSSL in a job don't have a code)
const failure = (message: string): Error => new Error(`error:${message}`);

export const newRsaKey = (bits: number, exponent: number): RsaKey => {
  const key = generateRsa(bits, BigInt(exponent));
  return { type: "rsa", public: { n: key.n, e: key.e }, private: key };
};

/** As the browser makes one, which is a lot faster. It only knows the two usual exponents. */
export async function newWebRsaKey(bits: number, exponent: number): Promise<RsaKey> {
  const isPossible = globalThis.crypto?.subtle && bits >= 1024 && bits % 8 === 0 && (exponent === 3 || exponent === 65537);
  if (!isPossible) return newRsaKey(bits, exponent);
  const algorithm = {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: bits,
    publicExponent: exponent === 3 ? Uint8Array.of(3) : Uint8Array.of(1, 0, 1),
    hash: "SHA-256",
  };
  try {
    const { privateKey } = await crypto.subtle.generateKey(algorithm, true, ["sign"]);
    const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
    return readPrivateKey(bytes, "pkcs8", undefined) as RsaKey;
  } catch {
    return newRsaKey(bits, exponent);
  }
}

export const withPssLimits = (key: RsaKey, limits: PssLimits | undefined): RsaKey => ({
  ...key,
  type: "rsa-pss",
  limits,
});

/** FIPS 186-4, without a way to check how the primes were made. */
export function newDsaKey(bits: number, divisorBits: number | undefined): DsaKey {
  const orderBits = divisorBits === undefined ? 224 : divisorBits || (bits >= 2048 ? 256 : 160);
  if (bits < 512 || ![160, 224, 256].includes(orderBits)) {
    throw failure("030000E9:digital envelope routines::provider keymgmt failure");
  }
  const size = Math.ceil(bits / 64) * 64;
  if (size < 1024) throw failure("05000072:dsa routines::bad ffc parameters");
  const q = makePrime(orderBits);
  const p = makePrime(size, { add: 2n * q, rem: 1n });
  let g = 1n;
  while (g === 1n) g = power(randomBelow(p), (p - 1n) / q, p);
  const x = randomBelow(q);
  return { type: "dsa", public: { p, q, g, y: power(g, x, p) }, private: x };
}

export function newEcKey(curve: Curve, isExplicit: boolean): EcKey {
  const scalar = newScalar(curve);
  return { type: "ec", curve, isExplicit, public: publicPoint(curve, scalar), private: scalar };
}

export function newFixedCurveKey(type: FixedCurve): FixedCurveKey {
  const secret = randomBytes(FIXED_CURVES[type].size);
  return { type, public: publicKeyOf(type, secret), private: secret };
}

export function newDhKey(group: Group): DhKey {
  const { p, g } = group;
  if (bitLength(p) < MIN_BITS) throw failure("0280007E:Diffie-Hellman routines::modulus too small");
  const x = newPrivateNumber(group);
  return { type: "dh", public: { p, g, y: power(g, x, p) }, private: x };
}

export function newDhKeyOfSize(bits: number, generator: number): DhKey {
  if (bits < MIN_BITS) throw failure("0280007E:Diffie-Hellman routines::modulus too small");
  if (bits > MAX_BITS) throw failure("0280007F:Diffie-Hellman routines::modulus too large");
  if (generator < 2) throw failure("02800065:Diffie-Hellman routines::bad generator");
  return newDhKey(makeGroup(bits, generator));
}
