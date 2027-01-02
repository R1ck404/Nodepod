// Triple DES, which old encrypted keys and XML encryption still use.

import type { BlockCipher } from "./aes.js";

const BOXES = [
  "e4d12fb83a6c59070f74e2d1a6cb953841e8d62bfc973a50fc8249175b3ea06d",
  "f18e6b34972dc05a3d47f28ec01a69b50e7ba4d158c6932fd8a13f42b67c05e9",
  "a09e63f51dc7b428d709346a285ecbf1d6498f30b12c5ae71ad069874fe3b52c",
  "7de3069a1285bc4fd8b56f03472c1ae9a690cb7df13e52843f06a1d8945bc72e",
  "2c417ab6853fd0e9eb2c47d150fa3986421bad78f9c5630eb8c71e2d6f09a453",
  "c1af92680d34e75baf427c9561de0b389ef528c3704a1db6432c95fabe17608d",
  "4b2ef08d3c975a61d0b7491ae35c2f8614bdc37eaf6805926bd814a7950fe23c",
  "d2846fb1a93e50c71fd8a374c56b0e927b419ce206adf35821e74a8dfc90356b",
];
// (these count bits from 1, starting with the highest)
const AFTER_BOXES = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];
const FROM_KEY = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47,
  39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const FROM_HALVES = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40,
  51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const TURNS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

let boxes: Uint32Array[] | undefined;

/** What six bits give in each of the boxes, with its bits already in their places. */
const getBoxes = (): Uint32Array[] =>
  (boxes ??= BOXES.map((digits, box) =>
    new Uint32Array(64).map((_, six) => {
      const row = ((six >> 4) & 2) | (six & 1);
      const four = parseInt(digits[row * 16 + ((six >> 1) & 15)], 16) << (4 * (7 - box));
      return AFTER_BOXES.reduce((bits, from, to) => bits | (((four >>> (32 - from)) & 1) << (31 - to)), 0);
    }),
  ));

/** Six bits for each of the boxes, for the 16 rounds. */
function makeRounds(key: Uint8Array): Uint8Array {
  const bits = FROM_KEY.map((at) => (key[(at - 1) >> 3] >> (7 - ((at - 1) & 7))) & 1);
  const rounds = new Uint8Array(16 * 8);
  let turned = 0;
  TURNS.forEach((turn, round) => {
    turned += turn;
    FROM_HALVES.forEach((from, to) => {
      const half = from > 28 ? 28 : 0;
      const bit = bits[half + ((from - 1 - half + turned) % 28)];
      rounds[round * 8 + Math.floor(to / 6)] |= bit << (5 - (to % 6));
    });
  });
  return rounds;
}

/** With a key of 16 or 24 bytes: two or three keys of DES. */
export class TripleDes implements BlockCipher {
  readonly size = 8;
  readonly #keys: Uint8Array[];

  constructor(key: Uint8Array) {
    getBoxes();
    const [a, b, c] = [0, 8, 16].map((at) => key.subarray(at, at + 8)).filter((part) => part.length > 0).map(makeRounds);
    this.#keys = [a, b, c ?? a];
  }

  encrypt(from: Uint8Array, fromAt: number, to: Uint8Array, toAt: number): void {
    const [a, b, c] = this.#keys;
    apply(a, b, c, 0, from, fromAt, to, toAt);
  }

  decrypt(from: Uint8Array, fromAt: number, to: Uint8Array, toAt: number): void {
    const [a, b, c] = this.#keys;
    apply(c, b, a, 15, from, fromAt, to, toAt);
  }
}

/** `first` is the round to start with: 0 to encrypt, 15 to decrypt. The key in the middle goes the other way. */
function apply(
  a: Uint8Array,
  b: Uint8Array,
  c: Uint8Array,
  first: 0 | 15,
  from: Uint8Array,
  at: number,
  to: Uint8Array,
  toAt: number,
): void {
  const [s0, s1, s2, s3, s4, s5, s6, s7] = boxes!;
  let left = (from[at] << 24) | (from[at + 1] << 16) | (from[at + 2] << 8) | from[at + 3];
  let right = (from[at + 4] << 24) | (from[at + 5] << 16) | (from[at + 6] << 8) | from[at + 7];
  let swap: number;
  // the first permutation: bits of the two halves change places
  swap = ((left >>> 4) ^ right) & 0x0f0f0f0f;
  right ^= swap;
  left ^= swap << 4;
  swap = ((left >>> 16) ^ right) & 0xffff;
  right ^= swap;
  left ^= swap << 16;
  swap = ((right >>> 2) ^ left) & 0x33333333;
  left ^= swap;
  right ^= swap << 2;
  swap = ((right >>> 8) ^ left) & 0xff00ff;
  left ^= swap;
  right ^= swap << 8;
  swap = ((left >>> 1) ^ right) & 0x55555555;
  right ^= swap;
  left ^= swap << 1;

  for (let pass = 0; pass < 3; pass++) {
    const keys = pass === 0 ? a : pass === 1 ? b : c;
    const mask = pass === 1 ? first ^ 15 : first;
    for (let i = 0; i < 16; i++) {
      const k = (i ^ mask) * 8;
      const mixed =
        s0[(((right << 5) | (right >>> 27)) & 63) ^ keys[k]] ^
        s1[((right >>> 23) & 63) ^ keys[k + 1]] ^
        s2[((right >>> 19) & 63) ^ keys[k + 2]] ^
        s3[((right >>> 15) & 63) ^ keys[k + 3]] ^
        s4[((right >>> 11) & 63) ^ keys[k + 4]] ^
        s5[((right >>> 7) & 63) ^ keys[k + 5]] ^
        s6[((right >>> 3) & 63) ^ keys[k + 6]] ^
        s7[(((right << 1) | (right >>> 31)) & 63) ^ keys[k + 7]];
      swap = left ^ mixed;
      left = right;
      right = swap;
    }
    // (after the last round the halves don't change places)
    swap = left;
    left = right;
    right = swap;
  }

  // and the same back
  swap = ((left >>> 1) ^ right) & 0x55555555;
  right ^= swap;
  left ^= swap << 1;
  swap = ((right >>> 8) ^ left) & 0xff00ff;
  left ^= swap;
  right ^= swap << 8;
  swap = ((right >>> 2) ^ left) & 0x33333333;
  left ^= swap;
  right ^= swap << 2;
  swap = ((left >>> 16) ^ right) & 0xffff;
  right ^= swap;
  left ^= swap << 16;
  swap = ((left >>> 4) ^ right) & 0x0f0f0f0f;
  right ^= swap;
  left ^= swap << 4;
  for (let i = 0; i < 4; i++) {
    to[toAt + i] = left >>> (24 - 8 * i);
    to[toAt + 4 + i] = right >>> (24 - 8 * i);
  }
}
