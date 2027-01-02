// ChaCha20 and Poly1305 (RFC 8439).

const littleEndian = (bytes: Uint8Array, at: number): number =>
  bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24);

/** Gives the next 64 bytes of the key stream each time. */
export class ChaCha20 {
  readonly size = 64;
  readonly #state = new Int32Array(16);

  /** `counter` is that of the first block and the nonce: 4 + 12 bytes. */
  constructor(key: Uint8Array, counter: Uint8Array) {
    this.#state.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
    for (let i = 0; i < 8; i++) this.#state[4 + i] = littleEndian(key, 4 * i);
    for (let i = 0; i < 4; i++) this.#state[12 + i] = littleEndian(counter, 4 * i);
  }

  next(to: Uint8Array): void {
    const s = this.#state;
    let [a0, a1, a2, a3, b0, b1, b2, b3, c0, c1, c2, c3, d0, d1, d2, d3] = s;
    for (let i = 0; i < 10; i++) {
      a0 = (a0 + b0) | 0; d0 ^= a0; d0 = (d0 << 16) | (d0 >>> 16);
      c0 = (c0 + d0) | 0; b0 ^= c0; b0 = (b0 << 12) | (b0 >>> 20);
      a0 = (a0 + b0) | 0; d0 ^= a0; d0 = (d0 << 8) | (d0 >>> 24);
      c0 = (c0 + d0) | 0; b0 ^= c0; b0 = (b0 << 7) | (b0 >>> 25);
      a1 = (a1 + b1) | 0; d1 ^= a1; d1 = (d1 << 16) | (d1 >>> 16);
      c1 = (c1 + d1) | 0; b1 ^= c1; b1 = (b1 << 12) | (b1 >>> 20);
      a1 = (a1 + b1) | 0; d1 ^= a1; d1 = (d1 << 8) | (d1 >>> 24);
      c1 = (c1 + d1) | 0; b1 ^= c1; b1 = (b1 << 7) | (b1 >>> 25);
      a2 = (a2 + b2) | 0; d2 ^= a2; d2 = (d2 << 16) | (d2 >>> 16);
      c2 = (c2 + d2) | 0; b2 ^= c2; b2 = (b2 << 12) | (b2 >>> 20);
      a2 = (a2 + b2) | 0; d2 ^= a2; d2 = (d2 << 8) | (d2 >>> 24);
      c2 = (c2 + d2) | 0; b2 ^= c2; b2 = (b2 << 7) | (b2 >>> 25);
      a3 = (a3 + b3) | 0; d3 ^= a3; d3 = (d3 << 16) | (d3 >>> 16);
      c3 = (c3 + d3) | 0; b3 ^= c3; b3 = (b3 << 12) | (b3 >>> 20);
      a3 = (a3 + b3) | 0; d3 ^= a3; d3 = (d3 << 8) | (d3 >>> 24);
      c3 = (c3 + d3) | 0; b3 ^= c3; b3 = (b3 << 7) | (b3 >>> 25);

      a0 = (a0 + b1) | 0; d3 ^= a0; d3 = (d3 << 16) | (d3 >>> 16);
      c2 = (c2 + d3) | 0; b1 ^= c2; b1 = (b1 << 12) | (b1 >>> 20);
      a0 = (a0 + b1) | 0; d3 ^= a0; d3 = (d3 << 8) | (d3 >>> 24);
      c2 = (c2 + d3) | 0; b1 ^= c2; b1 = (b1 << 7) | (b1 >>> 25);
      a1 = (a1 + b2) | 0; d0 ^= a1; d0 = (d0 << 16) | (d0 >>> 16);
      c3 = (c3 + d0) | 0; b2 ^= c3; b2 = (b2 << 12) | (b2 >>> 20);
      a1 = (a1 + b2) | 0; d0 ^= a1; d0 = (d0 << 8) | (d0 >>> 24);
      c3 = (c3 + d0) | 0; b2 ^= c3; b2 = (b2 << 7) | (b2 >>> 25);
      a2 = (a2 + b3) | 0; d1 ^= a2; d1 = (d1 << 16) | (d1 >>> 16);
      c0 = (c0 + d1) | 0; b3 ^= c0; b3 = (b3 << 12) | (b3 >>> 20);
      a2 = (a2 + b3) | 0; d1 ^= a2; d1 = (d1 << 8) | (d1 >>> 24);
      c0 = (c0 + d1) | 0; b3 ^= c0; b3 = (b3 << 7) | (b3 >>> 25);
      a3 = (a3 + b0) | 0; d2 ^= a3; d2 = (d2 << 16) | (d2 >>> 16);
      c1 = (c1 + d2) | 0; b0 ^= c1; b0 = (b0 << 12) | (b0 >>> 20);
      a3 = (a3 + b0) | 0; d2 ^= a3; d2 = (d2 << 8) | (d2 >>> 24);
      c1 = (c1 + d2) | 0; b0 ^= c1; b0 = (b0 << 7) | (b0 >>> 25);
    }
    const end = [a0, a1, a2, a3, b0, b1, b2, b3, c0, c1, c2, c3, d0, d1, d2, d3];
    for (let i = 0; i < 16; i++) {
      const word = (end[i] + s[i]) | 0;
      to[4 * i] = word;
      to[4 * i + 1] = word >>> 8;
      to[4 * i + 2] = word >>> 16;
      to[4 * i + 3] = word >>> 24;
    }
    s[12] = (s[12] + 1) | 0;
  }
}

/** Of whole blocks of 16 bytes, which is all that ChaCha20-Poly1305 needs. */
export class Poly1305 {
  // numbers of 130 bits, as ten of 13
  readonly #r: number[];
  #sum: number[] = new Array(10).fill(0);
  readonly #end: bigint;

  constructor(key: Uint8Array) {
    const clamped = key.slice(0, 16);
    for (const i of [3, 7, 11, 15]) clamped[i] &= 15;
    for (const i of [4, 8, 12]) clamped[i] &= 252;
    this.#r = toLimbs(clamped, 0, 0);
    this.#end = fromLittleEndian(key.subarray(16, 32));
  }

  update(blocks: Uint8Array): void {
    const r = this.#r;
    let sum = this.#sum;
    for (let at = 0; at < blocks.length; at += 16) {
      const block = toLimbs(blocks, at, 1);
      for (let i = 0; i < 10; i++) block[i] += sum[i];
      const next = new Array<number>(10);
      let carry = 0;
      for (let i = 0; i < 10; i++) {
        let total = carry;
        // (what is above 130 bits comes back times 5)
        for (let j = 0; j <= i; j++) total += block[j] * r[i - j];
        let over = 0;
        for (let j = i + 1; j < 10; j++) over += block[j] * r[i + 10 - j];
        total += over * 5;
        next[i] = total % 8192;
        carry = Math.floor(total / 8192);
      }
      next[0] += carry * 5;
      next[1] += Math.floor(next[0] / 8192);
      next[0] %= 8192;
      sum = next;
    }
    this.#sum = sum;
  }

  digest(): Uint8Array<ArrayBuffer> {
    const whole = this.#sum.reduceRight((value, limb) => (value << 13n) + BigInt(limb), 0n);
    let left = (whole % (2n ** 130n - 5n)) + this.#end;
    const tag = new Uint8Array(16);
    for (let i = 0; i < 16; i++, left >>= 8n) tag[i] = Number(left & 255n);
    return tag;
  }
}

/** 16 bytes, and the bit above them. */
function toLimbs(bytes: Uint8Array, at: number, top: 0 | 1): number[] {
  const limbs = new Array<number>(10);
  for (let i = 0; i < 10; i++) {
    const bit = 13 * i;
    const first = at + (bit >> 3);
    const last = at + 16;
    const byte = (index: number): number => (index < last ? bytes[index] : index === last ? top : 0);
    limbs[i] = ((byte(first) | (byte(first + 1) << 8) | (byte(first + 2) << 16)) >> (bit & 7)) & 8191;
  }
  return limbs;
}

const fromLittleEndian = (bytes: Uint8Array): bigint =>
  bytes.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);
