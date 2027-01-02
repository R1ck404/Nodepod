// What makes a cipher for data of any length out of one for a block.

import type { BlockCipher } from "./aes.js";
import { ChaCha20, Poly1305 } from "./chacha.js";
import { badDecrypt, opensslError } from "./errors.js";

export type Bytes = Uint8Array<ArrayBuffer>;

export interface RunningMode {
  update(data: Uint8Array): Bytes;
  final(): Bytes;
  /** For data that is only authenticated; false if it's too late for that. */
  addData?(data: Uint8Array, messageLength: number): boolean;
  /** The tag that the data should have: CCM needs it before the data. */
  expectTag?(tag: Uint8Array): void;
  /** That of the data; only after the end. */
  tag?(): Uint8Array;
}

const NOTHING = new Uint8Array(0);
const unsupportedState = (): Error => new Error("Trying to add data in unsupported state");
const wrongLength = (): Error => opensslError("1C80006B", "provider", "wrong final block length");

/** In the same time wherever the difference is. */
export function isSame(a: Uint8Array, b: Uint8Array): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

/* ------------------------------------------------------------------ */
/*  Whole blocks: ECB and CBC                                          */
/* ------------------------------------------------------------------ */

export class BlockMode implements RunningMode {
  isPadding = true;
  readonly #block: BlockCipher;
  readonly #last: Uint8Array | undefined;
  readonly #isEncrypting: boolean;
  /** What doesn't fill a block yet; to decrypt also the last block, as it can have padding. */
  readonly #rest: Uint8Array;
  #restLength = 0;

  /** ECB has no `iv`. */
  constructor(block: BlockCipher, iv: Uint8Array | undefined, isEncrypting: boolean) {
    this.#block = block;
    this.#last = iv && Uint8Array.from(iv);
    this.#isEncrypting = isEncrypting;
    this.#rest = new Uint8Array(block.size);
  }

  update(data: Uint8Array): Bytes {
    const { size } = this.#block;
    const total = this.#restLength + data.length;
    let count = Math.floor(total / size);
    if (!this.#isEncrypting && this.isPadding && count > 0 && total % size === 0) count--;
    const output = new Uint8Array(count * size);
    let at = 0;
    for (let block = 0; block < count; block++) {
      if (this.#restLength > 0) {
        at = size - this.#restLength;
        this.#rest.set(data.subarray(0, at), this.#restLength);
        this.#restLength = 0;
        this.#apply(this.#rest, 0, output, 0);
      } else {
        this.#apply(data, at, output, block * size);
        at += size;
      }
    }
    this.#rest.set(data.subarray(at), this.#restLength);
    this.#restLength += data.length - at;
    return output;
  }

  final(): Bytes {
    const { size } = this.#block;
    const output = new Uint8Array(size);
    if (this.#isEncrypting) {
      if (this.isPadding) this.#rest.fill(size - this.#restLength, this.#restLength);
      else if (this.#restLength === 0) return NOTHING;
      else if (this.#restLength !== size) throw wrongLength();
      this.#apply(this.#rest, 0, output, 0);
      return output;
    }
    if (this.#restLength === 0 && !this.isPadding) return NOTHING;
    if (this.#restLength !== size) throw wrongLength();
    this.#apply(this.#rest, 0, output, 0);
    if (!this.isPadding) return output;
    const padding = output[size - 1];
    if (padding === 0 || padding > size || !output.subarray(size - padding).every((byte) => byte === padding)) {
      throw badDecrypt();
    }
    return output.slice(0, size - padding);
  }

  #apply(from: Uint8Array, at: number, to: Uint8Array, toAt: number): void {
    const block = this.#block;
    const last = this.#last;
    if (!last) {
      if (this.#isEncrypting) block.encrypt(from, at, to, toAt);
      else block.decrypt(from, at, to, toAt);
    } else if (this.#isEncrypting) {
      for (let i = 0; i < last.length; i++) last[i] ^= from[at + i];
      block.encrypt(last, 0, last, 0);
      for (let i = 0; i < last.length; i++) to[toAt + i] = last[i];
    } else {
      block.decrypt(from, at, to, toAt);
      for (let i = 0; i < last.length; i++) {
        to[toAt + i] ^= last[i];
        last[i] = from[at + i];
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/*  A stream of bytes that the data is mixed with                      */
/* ------------------------------------------------------------------ */

abstract class StreamMode implements RunningMode {
  protected readonly stream: Uint8Array;
  #at: number;

  constructor(size: number) {
    this.stream = new Uint8Array(size);
    this.#at = size;
  }

  /** Puts the next bytes in `stream`. */
  protected abstract next(): void;

  update(data: Uint8Array): Bytes {
    const output = new Uint8Array(data.length);
    const { stream } = this;
    let at = this.#at;
    for (let i = 0; i < data.length; i++) {
      if (at === stream.length) {
        this.next();
        at = 0;
      }
      output[i] = data[i] ^ stream[at++];
    }
    this.#at = at;
    return output;
  }

  final(): Bytes {
    return NOTHING;
  }
}

export class Ctr extends StreamMode {
  readonly #block: BlockCipher;
  readonly #counter: Uint8Array;
  readonly #first: number;

  /** `width` is how many bytes at the end are the number that counts. */
  constructor(block: BlockCipher, counter: Uint8Array, width = counter.length) {
    super(block.size);
    this.#block = block;
    this.#counter = Uint8Array.from(counter);
    this.#first = counter.length - width;
  }

  protected next(): void {
    const counter = this.#counter;
    this.#block.encrypt(counter, 0, this.stream, 0);
    let i = counter.length - 1;
    while (i >= this.#first && ++counter[i] === 256) i--;
  }
}

export class Ofb extends StreamMode {
  readonly #block: BlockCipher;

  constructor(block: BlockCipher, iv: Uint8Array) {
    super(block.size);
    this.#block = block;
    this.stream.set(iv);
  }

  protected next(): void {
    this.#block.encrypt(this.stream, 0, this.stream, 0);
  }
}

export class ChaChaStream extends StreamMode {
  readonly #cipher: ChaCha20;

  constructor(key: Uint8Array, counter: Uint8Array) {
    super(64);
    this.#cipher = new ChaCha20(key, counter);
  }

  protected next(): void {
    this.#cipher.next(this.stream);
  }
}

/** Here it depends on the encrypted data before it. */
export class Cfb implements RunningMode {
  readonly #block: BlockCipher;
  readonly #last: Uint8Array;
  readonly #stream: Uint8Array;
  readonly #isEncrypting: boolean;
  readonly #step: 1 | 8 | undefined;
  #at = 0;

  /** `step` is how many bits go at a time, if that isn't a whole block. */
  constructor(block: BlockCipher, iv: Uint8Array, isEncrypting: boolean, step?: 1 | 8) {
    this.#block = block;
    this.#last = Uint8Array.from(iv);
    this.#stream = new Uint8Array(block.size);
    this.#isEncrypting = isEncrypting;
    this.#step = step;
  }

  update(data: Uint8Array): Bytes {
    const output = new Uint8Array(data.length);
    const last = this.#last;
    const stream = this.#stream;
    for (let i = 0; i < data.length; i++) {
      if (this.#step === 1) {
        output[i] = this.#applyBits(data[i]);
        continue;
      }
      if (this.#at === 0) this.#block.encrypt(last, 0, stream, 0);
      output[i] = data[i] ^ stream[this.#at];
      const encrypted = this.#isEncrypting ? output[i] : data[i];
      if (this.#step === 8) {
        last.copyWithin(0, 1);
        last[last.length - 1] = encrypted;
      } else {
        last[this.#at] = encrypted;
        this.#at = (this.#at + 1) % last.length;
      }
    }
    return output;
  }

  #applyBits(byte: number): number {
    const last = this.#last;
    let result = 0;
    for (let bit = 7; bit >= 0; bit--) {
      this.#block.encrypt(last, 0, this.#stream, 0);
      const from = (byte >> bit) & 1;
      const to = from ^ (this.#stream[0] >> 7);
      result |= to << bit;
      for (let i = 0; i < last.length - 1; i++) last[i] = (last[i] << 1) | (last[i + 1] >> 7);
      last[last.length - 1] = (last[last.length - 1] << 1) | (this.#isEncrypting ? to : from);
    }
    return result;
  }

  final(): Bytes {
    return NOTHING;
  }
}

/* ------------------------------------------------------------------ */
/*  With authentication: GCM and ChaCha20-Poly1305                     */
/* ------------------------------------------------------------------ */

/** Hands data on in blocks of 16 bytes. */
class InBlocks {
  readonly #rest = new Uint8Array(16);
  #restLength = 0;
  length = 0;

  constructor(readonly take: (blocks: Uint8Array) => void) {}

  update(data: Uint8Array): void {
    this.length += data.length;
    let at = 0;
    if (this.#restLength > 0) {
      at = Math.min(16 - this.#restLength, data.length);
      this.#rest.set(data.subarray(0, at), this.#restLength);
      this.#restLength += at;
      if (this.#restLength < 16) return;
      this.take(this.#rest);
      this.#restLength = 0;
    }
    const end = data.length - ((data.length - at) % 16);
    if (end > at) this.take(data.subarray(at, end));
    this.#rest.set(data.subarray(end));
    this.#restLength = data.length - end;
  }

  /** Fills the last block with zeros. */
  pad(): void {
    if (this.#restLength === 0) return;
    this.take(this.#rest.fill(0, this.#restLength));
    this.#restLength = 0;
  }
}

/** Each block times a secret number, in the field of 2^128. */
class Ghash {
  /** What each value of each half byte of a block gives: 32 × 16 × 4 words. */
  readonly #table = new Uint32Array(32 * 16 * 4);
  readonly #sum = new Uint8Array(16);

  constructor(key: Uint8Array) {
    const table = this.#table;
    const view = new DataView(key.buffer, key.byteOffset, 16);
    let words = [0, 4, 8, 12].map((at) => view.getUint32(at));
    for (let half = 0; half < 32; half++) {
      for (let bit = 8; bit > 0; bit >>= 1) {
        for (let value = 0; value < 16; value++) {
          if (value & bit) for (let i = 0; i < 4; i++) table[(half * 16 + value) * 4 + i] ^= words[i];
        }
        const isOdd = words[3] & 1;
        words = words.map((word, i) => ((word >>> 1) | (i > 0 ? words[i - 1] << 31 : 0)) >>> 0);
        if (isOdd) words[0] = (words[0] ^ 0xe1000000) >>> 0;
      }
    }
  }

  update(blocks: Uint8Array): void {
    const table = this.#table;
    const sum = this.#sum;
    for (let at = 0; at < blocks.length; at += 16) {
      let a = 0;
      let b = 0;
      let c = 0;
      let d = 0;
      for (let i = 0; i < 16; i++) {
        const byte = sum[i] ^ blocks[at + i];
        const high = (i * 32 + (byte >> 4)) * 4;
        const low = (i * 32 + 16 + (byte & 15)) * 4;
        a ^= table[high] ^ table[low];
        b ^= table[high + 1] ^ table[low + 1];
        c ^= table[high + 2] ^ table[low + 2];
        d ^= table[high + 3] ^ table[low + 3];
      }
      for (let i = 0; i < 4; i++) {
        const shift = 24 - 8 * i;
        sum[i] = a >>> shift;
        sum[4 + i] = b >>> shift;
        sum[8 + i] = c >>> shift;
        sum[12 + i] = d >>> shift;
      }
    }
  }

  digest(): Bytes {
    return Uint8Array.from(this.#sum);
  }
}

/** Two lengths as numbers of 64 bits. */
function lengthsOf(first: number, second: number, isLittleEndian: boolean): Uint8Array {
  const view = new DataView(new ArrayBuffer(16));
  view.setBigUint64(0, BigInt(first), isLittleEndian);
  view.setBigUint64(8, BigInt(second), isLittleEndian);
  return new Uint8Array(view.buffer);
}

abstract class AuthenticatedStream implements RunningMode {
  readonly #cipher: StreamMode;
  readonly #isEncrypting: boolean;
  #hasText = false;
  protected readonly data: InBlocks;
  protected readonly text: InBlocks;

  constructor(cipher: StreamMode, hash: { update(blocks: Uint8Array): void }, isEncrypting: boolean) {
    this.#cipher = cipher;
    this.#isEncrypting = isEncrypting;
    this.data = new InBlocks((blocks) => hash.update(blocks));
    this.text = new InBlocks((blocks) => hash.update(blocks));
  }

  addData(data: Uint8Array): boolean {
    if (this.#hasText) return false;
    this.data.update(data);
    return true;
  }

  update(data: Uint8Array): Bytes {
    if (data.length === 0) return NOTHING;
    if (!this.#hasText) this.data.pad();
    this.#hasText = true;
    const output = this.#cipher.update(data);
    this.text.update(this.#isEncrypting ? output : data);
    return output;
  }

  final(): Bytes {
    this.data.pad();
    this.text.pad();
    return NOTHING;
  }

  abstract tag(): Uint8Array;
}

export class Gcm extends AuthenticatedStream {
  readonly #hash: Ghash;
  readonly #mask: Uint8Array;

  constructor(block: BlockCipher, iv: Uint8Array, isEncrypting: boolean) {
    const key = new Uint8Array(16);
    block.encrypt(key, 0, key, 0);
    let first = new Uint8Array(16);
    if (iv.length === 12) {
      first.set(iv);
      first[15] = 1;
    } else {
      const hash = new Ghash(key);
      const blocks = new InBlocks((data) => hash.update(data));
      blocks.update(iv);
      blocks.pad();
      hash.update(lengthsOf(0, iv.length * 8, false));
      first = hash.digest();
    }
    const cipher = new Ctr(block, first, 4);
    // (the first block of the stream is for the tag)
    const mask = cipher.update(new Uint8Array(16));
    const hash = new Ghash(key);
    super(cipher, hash, isEncrypting);
    this.#hash = hash;
    this.#mask = mask;
  }

  tag(): Uint8Array {
    this.#hash.update(lengthsOf(this.data.length * 8, this.text.length * 8, false));
    return this.#hash.digest().map((byte, i) => byte ^ this.#mask[i]);
  }
}

export class ChaChaPoly extends AuthenticatedStream {
  readonly #hash: Poly1305;

  constructor(key: Uint8Array, iv: Uint8Array, isEncrypting: boolean) {
    const counter = new Uint8Array(16);
    counter.set(iv, 4);
    const cipher = new ChaChaStream(key, counter);
    // (here the first block of the stream is the key for the tag)
    const hash = new Poly1305(cipher.update(new Uint8Array(64)));
    super(cipher, hash, isEncrypting);
    this.#hash = hash;
  }

  tag(): Uint8Array {
    this.#hash.update(lengthsOf(this.data.length, this.text.length, true));
    return this.#hash.digest();
  }
}

/* ------------------------------------------------------------------ */
/*  CCM                                                                */
/* ------------------------------------------------------------------ */

/** Starts with the length of the message, so it takes that in one piece. */
export class Ccm implements RunningMode {
  readonly #block: BlockCipher;
  readonly #iv: Uint8Array;
  readonly #tagLength: number;
  readonly #isEncrypting: boolean;
  #sum: Uint8Array | undefined;
  #length = -1;
  #tag: Uint8Array | undefined;
  #expected: Uint8Array | undefined;
  #hasFailed = false;

  constructor(block: BlockCipher, iv: Uint8Array, tagLength: number, isEncrypting: boolean) {
    this.#block = block;
    this.#iv = Uint8Array.from(iv);
    this.#tagLength = tagLength;
    this.#isEncrypting = isEncrypting;
  }

  #start(length: number, hasData: boolean): void {
    const first = new Uint8Array(16);
    const width = 15 - this.#iv.length;
    first[0] = (hasData ? 0x40 : 0) | (((this.#tagLength - 2) / 2) << 3) | (width - 1);
    first.set(this.#iv, 1);
    for (let i = 15, left = length; left > 0; i--, left = Math.floor(left / 256)) first[i] = left % 256;
    this.#block.encrypt(first, 0, first, 0);
    this.#sum = first;
    this.#length = length;
  }

  #addToSum(...parts: Uint8Array[]): void {
    const sum = this.#sum!;
    const blocks = new InBlocks((data) => {
      for (let at = 0; at < data.length; at += 16) {
        for (let i = 0; i < 16; i++) sum[i] ^= data[at + i];
        this.#block.encrypt(sum, 0, sum, 0);
      }
    });
    for (const part of parts) blocks.update(part);
    blocks.pad();
  }

  addData(data: Uint8Array, messageLength: number): boolean {
    if (this.#sum) return false;
    const { length } = data;
    this.#start(messageLength, length > 0);
    if (length === 0) return true;
    const size = length < 0xff00 ? [length >> 8, length] : [0xff, 0xfe, length >>> 24, length >>> 16, length >>> 8, length];
    this.#addToSum(new Uint8Array(size), data);
    return true;
  }

  expectTag(tag: Uint8Array): void {
    this.#expected = tag;
  }

  /** What is decrypted and is wrong isn't given, and final() says so. */
  update(data: Uint8Array): Bytes {
    if (!this.#sum) this.#start(data.length, false);
    if (this.#tag || data.length !== this.#length) {
      if (this.#isEncrypting) throw unsupportedState();
      this.#hasFailed = true;
      return NOTHING;
    }
    const counter = new Uint8Array(16);
    counter[0] = 14 - this.#iv.length;
    counter.set(this.#iv, 1);
    const cipher = new Ctr(this.#block, counter, 15 - this.#iv.length);
    const mask = cipher.update(new Uint8Array(16));
    const output = cipher.update(data);
    this.#addToSum(this.#isEncrypting ? data : output);
    this.#tag = this.#sum!.map((byte, i) => byte ^ mask[i]).subarray(0, this.#tagLength);
    return this.#isEncrypting || (this.#expected && isSame(this.#tag, this.#expected)) ? output : NOTHING;
  }

  final(): Bytes {
    if (this.#tag) return NOTHING;
    if (this.#isEncrypting) throw opensslError("1C800077", "provider", "tag not set");
    return this.update(NOTHING);
  }

  tag(): Uint8Array {
    return this.#tag && !this.#hasFailed ? this.#tag : NOTHING;
  }
}

/* ------------------------------------------------------------------ */
/*  Keys                                                               */
/* ------------------------------------------------------------------ */

/** RFC 3394, and with padding, for keys of any length, RFC 5649. */
export class KeyWrap implements RunningMode {
  readonly #block: BlockCipher;
  readonly #iv: Uint8Array;
  readonly #isEncrypting: boolean;
  readonly #isPadded: boolean;

  constructor(block: BlockCipher, iv: Uint8Array, isEncrypting: boolean, isPadded: boolean) {
    this.#block = block;
    this.#iv = Uint8Array.from(iv);
    this.#isEncrypting = isEncrypting;
    this.#isPadded = isPadded;
  }

  update(data: Uint8Array): Bytes {
    if (data.length === 0) return NOTHING;
    const output = this.#isEncrypting ? this.#wrap(data) : this.#unwrap(data);
    if (!output) throw unsupportedState();
    return output;
  }

  #wrap(data: Uint8Array): Bytes | undefined {
    if (!this.#isPadded && (data.length % 8 !== 0 || data.length < 16)) return undefined;
    const output = new Uint8Array(8 + Math.ceil(data.length / 8) * 8);
    output.set(this.#iv);
    if (this.#isPadded) new DataView(output.buffer).setUint32(4, data.length);
    output.set(data, 8);
    if (output.length === 16) this.#block.encrypt(output, 0, output, 0);
    else this.#mix(output);
    return output;
  }

  #unwrap(data: Uint8Array): Bytes | undefined {
    if (data.length % 8 !== 0 || data.length < (this.#isPadded ? 16 : 24)) return undefined;
    const output = Uint8Array.from(data);
    if (output.length === 16) this.#block.decrypt(output, 0, output, 0);
    else this.#mix(output);
    if (!isSame(output.subarray(0, this.#iv.length), this.#iv)) return undefined;
    if (!this.#isPadded) return output.slice(8);
    const end = 8 + new DataView(output.buffer).getUint32(4);
    if (end > output.length || end <= output.length - 8 || output.subarray(end).some((byte) => byte !== 0)) return undefined;
    return output.slice(8, end);
  }

  /** Six times over all parts of 8 bytes but the first, which is mixed with each of them. */
  #mix(data: Uint8Array): void {
    const count = data.length / 8 - 1;
    const block = new Uint8Array(16);
    const view = new DataView(block.buffer);
    block.set(data.subarray(0, 8));
    for (let i = 0; i < 6 * count; i++) {
      const step = this.#isEncrypting ? i : 6 * count - 1 - i;
      const at = 8 * (1 + (step % count));
      block.set(data.subarray(at, at + 8), 8);
      if (this.#isEncrypting) this.#block.encrypt(block, 0, block, 0);
      view.setUint32(4, view.getUint32(4) ^ (step + 1));
      if (!this.#isEncrypting) this.#block.decrypt(block, 0, block, 0);
      data.set(block.subarray(8), at);
    }
    data.set(block.subarray(0, 8));
  }

  final(): Bytes {
    return NOTHING;
  }
}
