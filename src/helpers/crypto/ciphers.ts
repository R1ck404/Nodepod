// The ciphers of node:crypto by name: AES, Triple DES and ChaCha20.
// `RunningCipher` is what Node has in C++ for a Cipheriv or a Decipheriv.

import { nativeError } from "../argument-errors.js";
import { Aes } from "./aes.js";
import {
  BlockMode,
  type Bytes,
  Ccm,
  Cfb,
  ChaChaPoly,
  ChaChaStream,
  Ctr,
  Gcm,
  isSame,
  KeyWrap,
  Ofb,
  type RunningMode,
} from "./cipher-modes.js";
import { TripleDes } from "./des.js";
import { unsupported } from "./errors.js";

/* ------------------------------------------------------------------ */
/*  Names                                                              */
/* ------------------------------------------------------------------ */

export interface CipherInfo {
  mode: "cbc" | "ccm" | "cfb" | "ctr" | "ecb" | "gcm" | "ofb" | "stream" | "wrap";
  name: string;
  nid: number;
  blockSize?: number;
  ivLength?: number;
  keyLength: number;
}

interface Cipher extends CipherInfo {
  aliases: string[];
  isAuthenticated?: boolean;
  /** How many bits of CFB go at a time, if that isn't a whole block. */
  step?: 1 | 8;
  isPadded?: boolean;
}

function listCiphers(): Cipher[] {
  const all: Cipher[] = [];
  const add = (
    name: string,
    nid: number,
    mode: CipherInfo["mode"],
    [blockSize, ivLength, keyLength]: number[],
    { aliases = [], ...more }: Partial<Cipher> = {},
  ): void => {
    const info: Cipher = { name, nid, mode, keyLength, aliases, ...more };
    // (what a cipher doesn't have, getCipherInfo() leaves out)
    if (blockSize) info.blockSize = blockSize;
    if (ivLength) info.ivLength = ivLength;
    all.push(info);
  };
  add("chacha20", 1019, "stream", [0, 16, 32]);
  add("chacha20-poly1305", 1018, "stream", [0, 12, 32], { isAuthenticated: true });
  [128, 192, 256].forEach((bits, i) => {
    const key = bits / 8;
    const aes = `aes-${bits}`;
    const id = `id-aes${bits}`;
    add(`${aes}-ecb`, 418 + 4 * i, "ecb", [16, 0, key]);
    add(`${aes}-cbc`, 419 + 4 * i, "cbc", [16, 16, key], { aliases: [`aes${bits}`] });
    add(`${aes}-ofb`, 420 + 4 * i, "ofb", [1, 16, key]);
    add(`${aes}-cfb`, 421 + 4 * i, "cfb", [1, 16, key]);
    add(`${aes}-cfb1`, 650 + i, "cfb", [1, 16, key], { step: 1 });
    add(`${aes}-cfb8`, 653 + i, "cfb", [1, 16, key], { step: 8 });
    add(`${aes}-ctr`, 904 + i, "ctr", [1, 16, key]);
    add(`${id}-GCM`, 895 + 3 * i, "gcm", [1, 12, key], { aliases: [`${aes}-gcm`], isAuthenticated: true });
    add(`${id}-CCM`, 896 + 3 * i, "ccm", [1, 12, key], { aliases: [`${aes}-ccm`], isAuthenticated: true });
    add(`${id}-wrap`, 788 + i, "wrap", [8, 8, key], { aliases: [`aes${bits}-wrap`] });
    add(`${id}-wrap-pad`, 897 + 3 * i, "wrap", [8, 4, key], { aliases: [`aes${bits}-wrap-pad`], isPadded: true });
  });
  add("des-ede", 32, "ecb", [8, 0, 16], { aliases: ["des-ede-ecb"] });
  add("des-ede-cbc", 43, "cbc", [8, 8, 16]);
  add("des-ede-cfb", 60, "cfb", [1, 8, 16]);
  add("des-ede-ofb", 62, "ofb", [1, 8, 16]);
  add("des-ede3", 33, "ecb", [8, 0, 24], { aliases: ["des-ede3-ecb"] });
  add("des-ede3-cbc", 44, "cbc", [8, 8, 24], { aliases: ["des3"] });
  add("des-ede3-cfb", 61, "cfb", [1, 8, 24]);
  add("des-ede3-cfb1", 658, "cfb", [1, 8, 24], { step: 1 });
  add("des-ede3-cfb8", 659, "cfb", [1, 8, 24], { step: 8 });
  add("des-ede3-ofb", 63, "ofb", [1, 8, 24]);
  return all;
}

// (OpenSSL has these only when it's told to load its old ones)
const OLD = /^(?:bf|blowfish|cast5?|des|desx|idea|rc2|rc4|rc5|seed)(?:-|$)/;

let ciphers: Map<string | number, Cipher> | undefined;

function getCiphers(): Map<string | number, Cipher> {
  if (ciphers) return ciphers;
  ciphers = new Map();
  for (const cipher of listCiphers()) {
    for (const key of [cipher.name.toLowerCase(), ...cipher.aliases, cipher.nid]) ciphers.set(key, cipher);
  }
  return ciphers;
}

const findCipher = (name: string | number): Cipher | undefined =>
  getCiphers().get(typeof name === "string" ? name.toLowerCase() : name);

export function cipherNames(): string[] {
  const names = [...new Set(getCiphers().values())].flatMap((cipher) => [cipher.name, ...cipher.aliases]);
  return names.sort((a, b) => (a < b ? -1 : 1));
}

const isCcmNonce = (length: number): boolean => length >= 7 && length <= 13;

/** Undefined too if the cipher can't have a key or an IV of these lengths. */
export function cipherInfo(nameOrNid: string | number, keyLength?: number, ivLength?: number): CipherInfo | undefined {
  const cipher = findCipher(nameOrNid);
  if (!cipher || (keyLength !== undefined && keyLength !== cipher.keyLength)) return undefined;
  if (ivLength !== undefined) {
    let isPossible = ivLength === (cipher.ivLength ?? 0);
    if (cipher.mode === "ccm") isPossible = isCcmNonce(ivLength);
    else if (cipher.mode === "gcm") isPossible = ivLength > 0;
    if (!isPossible) return undefined;
  }
  const { mode, name, nid, blockSize } = cipher;
  return {
    mode,
    name: name.toLowerCase(),
    nid,
    ...(blockSize ? { blockSize } : {}),
    ...(cipher.ivLength ? { ivLength: ivLength ?? cipher.ivLength } : {}),
    keyLength: cipher.keyLength,
  };
}

/* ------------------------------------------------------------------ */
/*  Encrypting and decrypting                                          */
/* ------------------------------------------------------------------ */

const invalidTag = (length: number): Error =>
  nativeError(TypeError, "ERR_CRYPTO_INVALID_AUTH_TAG", `Invalid authentication tag length: ${length}`);
const invalidIv = (): Error => nativeError(TypeError, "ERR_CRYPTO_INVALID_IV", "Invalid initialization vector");
const invalidLength = (): Error => nativeError(RangeError, "ERR_CRYPTO_INVALID_MESSAGELEN", "Invalid message length");

const isGcmTag = (length: number): boolean => length === 4 || length === 8 || (length >= 12 && length <= 16);

function startMode(cipher: Cipher, key: Uint8Array, iv: Uint8Array, isEncrypting: boolean, tagLength: number): RunningMode {
  const { mode, name } = cipher;
  if (name === "chacha20") return new ChaChaStream(key, iv);
  if (mode === "stream") return new ChaChaPoly(key, iv, isEncrypting);
  const block = name.startsWith("des") ? new TripleDes(key) : new Aes(key);
  switch (mode) {
    case "ecb":
      return new BlockMode(block, undefined, isEncrypting);
    case "cbc":
      return new BlockMode(block, iv, isEncrypting);
    case "ctr":
      return new Ctr(block, iv);
    case "ofb":
      return new Ofb(block, iv);
    case "cfb":
      return new Cfb(block, iv, isEncrypting, cipher.step);
    case "gcm":
      return new Gcm(block, iv, isEncrypting);
    case "ccm":
      return new Ccm(block, iv, tagLength, isEncrypting);
    case "wrap":
      return new KeyWrap(block, iv, isEncrypting, cipher.isPadded ?? false);
  }
}

export class RunningCipher {
  readonly #cipher: Cipher;
  readonly #isEncrypting: boolean;
  /** Undefined after the end. */
  #mode: RunningMode | undefined;
  #tagLength: number;
  #tag: Uint8Array | undefined;
  #longest = 2 ** 31 - 1;

  /** `tagLength` is -1 if it isn't given, and `iv` null if there is none. */
  constructor(name: string, key: Uint8Array, iv: Uint8Array | null, isEncrypting: boolean, tagLength: number) {
    const cipher = findCipher(name);
    if (!cipher) {
      if (OLD.test(name.toLowerCase())) throw unsupported();
      throw nativeError(Error, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
    }
    this.#cipher = cipher;
    this.#isEncrypting = isEncrypting;
    this.#tagLength = tagLength;
    const { mode, ivLength = 0 } = cipher;
    const given = iv ? iv.length : 0;
    if (given === 0 ? ivLength !== 0 : mode !== "gcm" && mode !== "ccm" && given !== ivLength) throw invalidIv();
    if (cipher.isAuthenticated) this.#checkLengths(given);
    if (key.length !== cipher.keyLength) throw nativeError(RangeError, "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length");
    this.#mode = startMode(cipher, key, iv!, isEncrypting, this.#tagLength);
  }

  #checkLengths(ivLength: number): void {
    const { mode, aliases } = this.#cipher;
    if (mode === "ccm" && !isCcmNonce(ivLength)) throw invalidIv();
    if (mode === "gcm") {
      if (this.#tagLength !== -1 && !isGcmTag(this.#tagLength)) throw invalidTag(this.#tagLength);
      return;
    }
    if (this.#tagLength === -1 && mode === "ccm") {
      throw nativeError(TypeError, "ERR_CRYPTO_INVALID_AUTH_TAG", `authTagLength required for ${aliases[0]}`);
    }
    if (this.#tagLength === -1) this.#tagLength = 16;
    const length = this.#tagLength;
    const isPossible = mode === "ccm" ? length >= 4 && length % 2 === 0 : length > 0;
    if (!isPossible || length > 16) throw invalidTag(length);
    if (mode === "ccm") this.#longest = Math.min(this.#longest, 2 ** (8 * (15 - ivLength)) - 1);
  }

  setAutoPadding(isPadding: boolean): boolean {
    if (!this.#mode) return false;
    if (this.#mode instanceof BlockMode) this.#mode.isPadding = isPadding;
    return true;
  }

  setAAD(data: Uint8Array, messageLength: number): boolean {
    if (!this.#mode?.addData) return false;
    if (this.#cipher.mode === "ccm") {
      if (messageLength < 0) {
        throw nativeError(TypeError, "ERR_MISSING_ARGS", "options.plaintextLength required for CCM mode with AAD");
      }
      if (messageLength > this.#longest) throw invalidLength();
    }
    return this.#mode.addData(data, messageLength);
  }

  setAuthTag(tag: Uint8Array): boolean {
    const { mode, isAuthenticated } = this.#cipher;
    if (!this.#mode || !isAuthenticated || this.#isEncrypting || this.#tag) return false;
    const isPossible =
      mode === "gcm"
        ? (this.#tagLength === -1 || this.#tagLength === tag.length) && isGcmTag(tag.length)
        : this.#tagLength === tag.length;
    if (!isPossible) throw invalidTag(tag.length);
    this.#tagLength = tag.length;
    this.#tag = Uint8Array.from(tag);
    this.#mode.expectTag?.(this.#tag);
    return true;
  }

  /** Only of what was encrypted, after the end. */
  getAuthTag(): Uint8Array | undefined {
    return this.#mode || !this.#isEncrypting ? undefined : this.#tag;
  }

  update(data: Uint8Array): Bytes {
    // (OpenSSL counts in 32 bits)
    const isTooLong = data.length + (this.#cipher.blockSize ?? 1) >= 2 ** 31;
    if (!this.#mode || isTooLong) throw new Error("Trying to add data in unsupported state");
    if (data.length > this.#longest) throw invalidLength();
    return this.#mode.update(data);
  }

  final(): Bytes {
    const mode = this.#mode;
    if (!mode) throw nativeError(Error, "ERR_CRYPTO_INVALID_STATE", "Invalid state");
    this.#mode = undefined;
    const output = mode.final();
    if (!mode.tag) return output;
    const tag = mode.tag();
    if (this.#isEncrypting) this.#tag = tag.slice(0, this.#tagLength === -1 ? 16 : this.#tagLength);
    else if (!this.#tag || !isSame(tag.subarray(0, this.#tag.length), this.#tag)) {
      throw new Error("Unsupported state or unable to authenticate data");
    }
    return output;
  }
}
