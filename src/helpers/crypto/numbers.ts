// Arithmetic with big numbers for RSA, DSA and Diffie-Hellman.

export function toNumber(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  let hex = "0x";
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
  return BigInt(hex);
}

/** Big-endian; without a length as short as possible. */
export function toBytes(value: bigint, length?: number): Uint8Array {
  let hex = value.toString(16);
  if (length !== undefined) hex = hex.padStart(length * 2, "0");
  else if (hex.length % 2) hex = `0${hex}`;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  return bytes;
}

export const bitLength = (value: bigint): number => (value === 0n ? 0 : value.toString(2).length);

/** value ** exponent % modulus, four bits of the exponent at a time. */
export function power(value: bigint, exponent: bigint, modulus: bigint): bigint {
  if (modulus === 1n) return 0n;
  const base = ((value % modulus) + modulus) % modulus;
  const digits = exponent.toString(16);
  if (digits.length < 8) {
    let result = 1n;
    for (const bit of exponent.toString(2)) {
      result = (result * result) % modulus;
      if (bit === "1") result = (result * base) % modulus;
    }
    return result;
  }
  const powers = [1n, base];
  for (let i = 2; i < 16; i++) powers.push((powers[i - 1] * base) % modulus);
  let result = powers[parseInt(digits[0], 16)];
  for (let i = 1; i < digits.length; i++) {
    for (let j = 0; j < 4; j++) result = (result * result) % modulus;
    const digit = parseInt(digits[i], 16);
    if (digit) result = (result * powers[digit]) % modulus;
  }
  return result;
}

/** The number that makes 1 with `value`, or undefined if there is none. */
export function inverse(value: bigint, modulus: bigint): bigint | undefined {
  let [low, high] = [((value % modulus) + modulus) % modulus, modulus];
  let [x, y] = [1n, 0n];
  while (low > 1n) {
    const quotient = high / low;
    [low, high] = [high % low, low];
    [x, y] = [y - quotient * x, x];
  }
  return low === 1n ? ((x % modulus) + modulus) % modulus : undefined;
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  // (getRandomValues gives 65,536 bytes at most)
  for (let i = 0; i < length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  return bytes;
}

/** A random number of at least 1 and below `limit`. */
export function randomBelow(limit: bigint): bigint {
  const bits = bitLength(limit);
  const extra = BigInt((8 - (bits % 8)) % 8);
  while (true) {
    const value = toNumber(randomBytes(Math.ceil(bits / 8))) >> extra;
    if (value > 0n && value < limit) return value;
  }
}

/* ------------------------------------------------------------------ */
/*  Primes                                                             */
/* ------------------------------------------------------------------ */

const primesBelow = new Map<number, number[]>();

/** The odd ones. */
function getSmallPrimes(limit: number): number[] {
  const known = primesBelow.get(limit);
  if (known) return known;
  const primes: number[] = [];
  const isDivisible = new Uint8Array(limit);
  for (let n = 3; n < limit; n += 2) {
    if (isDivisible[n]) continue;
    primes.push(n);
    for (let multiple = n * n; multiple < limit; multiple += 2 * n) isDivisible[multiple] = 1;
  }
  primesBelow.set(limit, primes);
  return primes;
}

/** Whether an odd number looks prime from `base`: a round of Miller-Rabin. */
function looksPrime(value: bigint, base: bigint): boolean {
  const last = value - 1n;
  let odd = last;
  let halvings = 0;
  while ((odd & 1n) === 0n) {
    odd >>= 1n;
    halvings++;
  }
  let x = power(base, odd, value);
  if (x === 1n || x === last) return true;
  for (let i = 1; i < halvings; i++) {
    x = (x * x) % value;
    if (x === last) return true;
  }
  return false;
}

/** With as many rounds as OpenSSL if none are given. */
export function isPrime(value: bigint, rounds = 0): boolean {
  if (value < 2n) return false;
  if (value === 2n) return true;
  if ((value & 1n) === 0n) return false;
  for (const prime of getSmallPrimes(2000)) {
    const n = BigInt(prime);
    if (value === n) return true;
    if (value % n === 0n) return false;
  }
  if (value < 4_000_000n) return true;
  // (a random large number that passes a few rounds is prime, one that
  // somebody else chose may be made to pass them)
  for (let round = 0; round < (rounds || 64); round++) {
    if (!looksPrime(value, randomBelow(value - 1n))) return false;
  }
  return true;
}

export interface PrimeOptions {
  /** (p - 1) / 2 has to be prime as well. */
  safe?: boolean;
  /** p % add has to be rem (1, or 3 for a safe prime). */
  add?: bigint;
  rem?: bigint;
  /** The two highest bits are 1, so that two of them make a number of the full length. */
  isHigh?: boolean;
}

/**
 * Which of `count` numbers from `value` on, `step` apart, a small prime
 * divides, or what is left of them in (n - 1) / 2. That is much faster than
 * looking whether they're prime, so the larger they are, the more it is worth.
 */
function findDivisible(value: bigint, step: bigint, count: number, primes: number[], safe: boolean): Uint8Array {
  const isDivisible = new Uint8Array(count);
  for (const prime of primes) {
    const modulus = BigInt(prime);
    const left = Number(value % modulus);
    const by = inverse(step, modulus);
    for (const rest of safe ? [0, 1] : [0]) {
      if (by === undefined) {
        if (left === rest) return isDivisible.fill(1);
        continue;
      }
      for (let i = ((rest - left + prime) * Number(by)) % prime; i < count; i += prime) isDivisible[i] = 1;
    }
  }
  return isDivisible;
}

/** A random prime of `bits` bits. */
export function makePrime(bits: number, { safe = false, add, rem, isHigh = false }: PrimeOptions = {}): bigint {
  const top = 1n << BigInt(bits - 1);
  const limit = top << 1n;
  const step = add ?? (safe ? 4n : 2n);
  const rest = rem ?? (add === undefined ? (safe ? 3n : 1n) : safe ? 3n % step : 1n % step);
  const rounds = bits >= 1024 ? 4 : bits >= 512 ? 7 : bits >= 256 ? 16 : 32;
  const primes = getSmallPrimes(safe ? (bits < 768 ? 2 ** 16 : 2 ** 20) : bits < 384 ? 2 ** 11 : 2 ** 14);
  const count = safe ? 2 ** 17 : 2 ** 12;
  while (true) {
    let value = bits > 1 ? top + (randomBelow(top) - 1n) : randomBelow(limit);
    if (isHigh) value |= top >> 1n;
    value += (((rest - value) % step) + step) % step;
    if (value >= limit) continue;
    if (bits < 24) {
      if (isPrime(value) && (!safe || isPrime(value >> 1n))) return value;
      continue;
    }
    // from here on up, leaving out what a small prime divides
    const isDivisible = findDivisible(value, step, count, primes, safe);
    for (let i = 0; i < count; i++) {
      if (isDivisible[i]) continue;
      const candidate = value + step * BigInt(i);
      if (candidate >= limit) break;
      // (2 is the fastest to try)
      if (!looksPrime(candidate, 2n) || (safe && !looksPrime(candidate >> 1n, 2n))) continue;
      if (isPrime(candidate, rounds) && (!safe || isPrime(candidate >> 1n, rounds))) return candidate;
    }
  }
}

