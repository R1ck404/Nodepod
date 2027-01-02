// AES, a block at a time, with tables that are made at its first use.

export interface BlockCipher {
  /** The length of a block, in bytes. */
  size: number;
  /** `from` and `to` can be the same bytes. */
  encrypt(from: Uint8Array, fromAt: number, to: Uint8Array, toAt: number): void;
  decrypt(from: Uint8Array, fromAt: number, to: Uint8Array, toAt: number): void;
}

interface Tables {
  box: Uint8Array;
  inverseBox: Uint8Array;
  /** The box, and the mixing of a column after it, for each of its four bytes. */
  mixed: Uint32Array[];
  unmixed: Uint32Array[];
}

let tables: Tables | undefined;

const double = (x: number): number => ((x << 1) ^ (x & 0x80 ? 0x11b : 0)) & 0xff;
const word = (a: number, b: number, c: number, d: number): number => ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;

function getTables(): Tables {
  if (tables) return tables;
  const box = new Uint8Array(256);
  const inverseBox = new Uint8Array(256);
  const fourOf = (): Uint32Array[] => Array.from({ length: 4 }, () => new Uint32Array(256));
  const mixed = fourOf();
  const unmixed = fourOf();
  // p goes through all numbers but 0, and q is the inverse of it
  let p = 1;
  let q = 1;
  do {
    p ^= double(p);
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    const spread = q * 0x101;
    box[p] = (q ^ (spread >> 7) ^ (spread >> 6) ^ (spread >> 5) ^ (spread >> 4) ^ 0x63) & 0xff;
  } while (p !== 1);
  box[0] = 0x63;
  for (let x = 0; x < 256; x++) {
    const s = box[x];
    inverseBox[s] = x;
    const s2 = double(s);
    const x2 = double(x);
    const x4 = double(x2);
    const x8 = double(x4);
    const forward = [s2, s, s, s2 ^ s];
    const back = [x8 ^ x4 ^ x2, x8 ^ x, x8 ^ x4 ^ x, x8 ^ x2 ^ x];
    for (let i = 0; i < 4; i++) {
      const turned = (bytes: number[]): number =>
        word(bytes[(4 - i) % 4], bytes[(5 - i) % 4], bytes[(6 - i) % 4], bytes[(7 - i) % 4]);
      mixed[i][x] = turned(forward);
      unmixed[i][s] = turned(back);
    }
  }
  return (tables = { box, inverseBox, mixed, unmixed });
}

/** With a key of 16, 24 or 32 bytes. */
export class Aes implements BlockCipher {
  readonly size = 16;
  readonly #rounds: number;
  readonly #keys: Uint32Array;
  #inverseKeys: Uint32Array | undefined;

  constructor(key: Uint8Array) {
    const { box } = getTables();
    const length = key.length / 4;
    this.#rounds = length + 6;
    const keys = new Uint32Array(4 * (this.#rounds + 1));
    const substitute = (x: number): number => word(box[x >>> 24], box[(x >>> 16) & 255], box[(x >>> 8) & 255], box[x & 255]);
    let round = 1;
    for (let i = 0; i < keys.length; i++) {
      if (i < length) {
        keys[i] = word(key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]);
        continue;
      }
      let last = keys[i - 1];
      if (i % length === 0) {
        last = substitute((last << 8) | (last >>> 24)) ^ (round << 24);
        round = double(round);
      } else if (length > 6 && i % length === 4) last = substitute(last);
      keys[i] = keys[i - length] ^ last;
    }
    this.#keys = keys;
  }

  encrypt(from: Uint8Array, fromAt: number, to: Uint8Array, toAt: number): void {
    const { box, mixed } = tables!;
    this.#apply(this.#keys, mixed, box, 4, from, fromAt, to, toAt);
  }

  decrypt(from: Uint8Array, fromAt: number, to: Uint8Array, toAt: number): void {
    const { inverseBox, unmixed } = tables!;
    this.#inverseKeys ??= this.#invertKeys();
    this.#apply(this.#inverseKeys, unmixed, inverseBox, 12, from, fromAt, to, toAt);
  }

  /**
   * The keys from last to first, those in between with their columns unmixed.
   * The rows move the other way to decrypt, which is the same as when the
   * second and the fourth column change places: in the keys here, and in what
   * `#apply` reads and writes.
   */
  #invertKeys(): Uint32Array {
    const { box, unmixed } = tables!;
    const [u0, u1, u2, u3] = unmixed;
    const last = this.#rounds;
    return this.#keys.map((_, i) => {
      const key = this.#keys[4 * (last - (i >> 2)) + (-i & 3)];
      if (i < 4 || i >= 4 * last) return key;
      return u0[box[key >>> 24]] ^ u1[box[(key >>> 16) & 255]] ^ u2[box[(key >>> 8) & 255]] ^ u3[box[key & 255]];
    });
  }

  /** `second` is where the second column is: at 4, or at 12 to decrypt. */
  #apply(
    keys: Uint32Array,
    [t0, t1, t2, t3]: Uint32Array[],
    box: Uint8Array,
    second: 4 | 12,
    from: Uint8Array,
    at: number,
    to: Uint8Array,
    toAt: number,
  ): void {
    const atB = at + second;
    const atD = at + 16 - second;
    let a = ((from[at] << 24) | (from[at + 1] << 16) | (from[at + 2] << 8) | from[at + 3]) ^ keys[0];
    let b = ((from[atB] << 24) | (from[atB + 1] << 16) | (from[atB + 2] << 8) | from[atB + 3]) ^ keys[1];
    let c = ((from[at + 8] << 24) | (from[at + 9] << 16) | (from[at + 10] << 8) | from[at + 11]) ^ keys[2];
    let d = ((from[atD] << 24) | (from[atD + 1] << 16) | (from[atD + 2] << 8) | from[atD + 3]) ^ keys[3];
    const end = 4 * this.#rounds;
    for (let k = 4; k < end; k += 4) {
      const e = t0[a >>> 24] ^ t1[(b >>> 16) & 255] ^ t2[(c >>> 8) & 255] ^ t3[d & 255] ^ keys[k];
      const f = t0[b >>> 24] ^ t1[(c >>> 16) & 255] ^ t2[(d >>> 8) & 255] ^ t3[a & 255] ^ keys[k + 1];
      const g = t0[c >>> 24] ^ t1[(d >>> 16) & 255] ^ t2[(a >>> 8) & 255] ^ t3[b & 255] ^ keys[k + 2];
      const h = t0[d >>> 24] ^ t1[(a >>> 16) & 255] ^ t2[(b >>> 8) & 255] ^ t3[c & 255] ^ keys[k + 3];
      a = e;
      b = f;
      c = g;
      d = h;
    }
    writeColumn(box, a, b, c, d, keys[end], to, toAt);
    writeColumn(box, b, c, d, a, keys[end + 1], to, toAt + second);
    writeColumn(box, c, d, a, b, keys[end + 2], to, toAt + 8);
    writeColumn(box, d, a, b, c, keys[end + 3], to, toAt + 16 - second);
  }
}

/** The last round, which doesn't mix the columns. */
function writeColumn(
  box: Uint8Array,
  a: number,
  b: number,
  c: number,
  d: number,
  key: number,
  to: Uint8Array,
  at: number,
): void {
  to[at] = box[a >>> 24] ^ (key >>> 24);
  to[at + 1] = box[(b >>> 16) & 255] ^ (key >>> 16);
  to[at + 2] = box[(c >>> 8) & 255] ^ (key >>> 8);
  to[at + 3] = box[d & 255] ^ key;
}
