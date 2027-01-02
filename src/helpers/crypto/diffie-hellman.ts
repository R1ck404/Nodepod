// Diffie-Hellman with numbers, and a shared secret from two keys of any kind.

import { type FixedCurve, multiplyPoint, sharedSecret } from "./curves.js";
import { mismatchingParameters } from "./errors.js";
import type { AsymmetricKey, DhKey } from "./key-data.js";
import { bitLength, isPrime, makePrime, power, randomBelow, toBytes } from "./numbers.js";

export interface Group {
  p: bigint;
  g: bigint;
  /** Of a private key, in bits. */
  length?: number;
}

// The primes of RFC 2409 and 3526 are made of pi and the first number that
// gives a safe prime: [bits, that number, bits of a private key].
const GROUPS: Record<string, [bits: number, offset: number, length?: number]> = {
  modp1: [768, 149686],
  modp2: [1024, 129093],
  modp5: [1536, 741804, 200],
  modp14: [2048, 124476, 225],
  modp15: [3072, 1690314, 275],
  modp16: [4096, 240904, 325],
  modp17: [6144, 929484, 375],
  modp18: [8192, 4743158, 400],
};

let pi: bigint | undefined;
const PI_BITS = 8192 + 64;

/** Pi times 2 ** bits, rounded down (Machin's formula). */
function scaledPi(bits: number): bigint {
  const arctan = (n: bigint): bigint => {
    let term = (1n << BigInt(PI_BITS)) / n;
    let sum = term;
    for (let i = 3n, sign = -1n; term > 0n; i += 2n, sign = -sign) {
      term /= n * n;
      sum += (sign * term) / i;
    }
    return sum;
  };
  pi ??= 4n * (4n * arctan(5n) - arctan(239n));
  return pi >> BigInt(PI_BITS - bits);
}

const groups = new Map<string, Group>();

export function findGroup(name: string): Group | undefined {
  const plain = name.toLowerCase();
  if (!Object.hasOwn(GROUPS, plain)) return undefined;
  let group = groups.get(plain);
  if (!group) {
    const [bits, offset, length] = GROUPS[plain];
    const middle = (scaledPi(bits - 130) + BigInt(offset)) << 64n;
    const p = (1n << BigInt(bits)) - (1n << BigInt(bits - 64)) - 1n + middle;
    groups.set(plain, (group = { p, g: 2n, length }));
  }
  return group;
}

/** The known group with these numbers, where a private key can be short. */
function knownGroup({ p, g }: Group): Group | undefined {
  const name = g === 2n && Object.keys(GROUPS).find((key) => GROUPS[key][0] === bitLength(p));
  const group = name ? findGroup(name) : undefined;
  return group?.length && group.p === p ? group : undefined;
}

export const MIN_BITS = 512;
export const MAX_BITS = 10000;

/** A group with a new prime, for which g is a good generator. */
export function makeGroup(bits: number, g: number): Group {
  const [add, rem] = g === 2 ? [24n, 23n] : g === 5 ? [60n, 59n] : [12n, 11n];
  return { p: makePrime(bits, { safe: true, add, rem }), g: BigInt(g) };
}

/** What is wrong with a group, in the bits that OpenSSL has for it. */
export function checkGroup(group: Group): number {
  const { p, g } = group;
  if (knownGroup(group)) return 0;
  const bits = bitLength(p);
  let problems = 0;
  if (g < 2n || g >= p - 1n) problems |= 8;
  if (bits < MIN_BITS) problems |= 128;
  if (bits > MAX_BITS) problems |= 256;
  if (!isPrime(p)) problems |= 1;
  else if (!isPrime(p >> 1n)) problems |= 2;
  return problems;
}

export function newPrivateNumber(group: Group): bigint {
  const length = group.length || knownGroup(group)?.length;
  const bits = length || bitLength(group.p) - 1;
  const top = 1n << BigInt(bits - 1);
  // (that of a known group can be shorter)
  return length ? randomBelow(top << 1n) : top + randomBelow(top);
}

export const checkPublicNumber = (group: Group, y: bigint): "small" | "invalid" | undefined => {
  if (y < 2n) return "small";
  if (y >= group.p - 1n) return "invalid";
  // in a known group, g makes half of the numbers
  return knownGroup(group) && power(y, group.p >> 1n, group.p) !== 1n ? "invalid" : undefined;
};

/** As many bytes as the prime has, or undefined if nothing is secret about it. */
export function sharedNumber({ p }: Group, x: bigint, y: bigint): Uint8Array | undefined {
  const z = power(y, x, p);
  return z > 1n && z !== p - 1n ? toBytes(z, Math.ceil(bitLength(p) / 8)) : undefined;
}

/** What two keys of the same type have in common, where the first one is private. */
export function agree(own: AsymmetricKey, other: AsymmetricKey): Uint8Array | undefined {
  if (own.type === "ec" && other.type === "ec") {
    if (own.curve !== other.curve) throw mismatchingParameters();
    return multiplyPoint(own.curve, own.private!, other.public);
  }
  if (own.type === "dh") {
    const [a, b] = [own.public, (other as DhKey).public];
    if (a.p !== b.p || a.g !== b.g) throw mismatchingParameters();
    return checkPublicNumber(a, b.y) ? undefined : sharedNumber(a, own.private!, b.y);
  }
  try {
    return sharedSecret(own.type as FixedCurve, own.private as Uint8Array, other.public as Uint8Array);
  } catch {
    return undefined;
  }
}
