// DiffieHellman, DiffieHellmanGroup, ECDH and diffieHellman(): Node's
// lib/internal/crypto/diffiehellman.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  invalidArgValue,
  nativeError,
  nodeError,
  requireInteger,
  requireObject,
  requireString,
} from "../helpers/argument-errors.js";
import { encodingOf } from "../helpers/buffer-encodings.js";
import { type Curve, findCurve, multiplyPoint, newScalar, publicPoint } from "../helpers/crypto/curves.js";
import {
  agree,
  checkGroup,
  checkPublicNumber,
  findGroup,
  type Group,
  makeGroup,
  MAX_BITS,
  MIN_BITS,
  newPrivateNumber,
  sharedNumber,
} from "../helpers/crypto/diffie-hellman.js";
import { opensslError } from "../helpers/crypto/errors.js";
import type { AsymmetricKey } from "../helpers/crypto/key-data.js";
import { bitLength, power, toBytes, toNumber } from "../helpers/crypto/numbers.js";
import type { Buffer } from "./buffer.js";
import {
  type BinaryLike,
  type Bytes,
  bytesOf,
  encode,
  type Handle,
  handleClass,
  isBuffer,
  kHandle,
  toBuffer,
} from "./crypto-common.js";
import { isKeyObject, type KeyObject, type PrivateKeyObject, type PublicKeyObject } from "./crypto-keys.js";

type Encoding = string | null | undefined;
type Output = Buffer | string;

const failed = (message: string): Error => nativeError(Error, "ERR_CRYPTO_OPERATION_FAILED", message);
const missing = (what: string): Error =>
  nativeError(Error, "ERR_CRYPTO_INVALID_STATE", `No ${what} - did you forget to generate one?`);
const invalidKey = (kind: string, message: string): Error => nativeError(RangeError, `ERR_CRYPTO_INVALID_${kind}`, message);
const INT32_MAX = 2 ** 31 - 1;

const isSizeOrBytes = (value: unknown): value is number | BinaryLike =>
  typeof value === "number" || typeof value === "string" || ArrayBuffer.isView(value) || isBuffer(value);
const requireSizeOrBytes = (value: unknown, name: string): void => {
  if (!isSizeOrBytes(value)) {
    throw invalidArgType(
      name,
      "one of type number or string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
      value,
    );
  }
  if (typeof value === "number") requireInteger(value, name, -INT32_MAX - 1, INT32_MAX);
};

/* ------------------------------------------------------------------ */
/*  With numbers                                                       */
/* ------------------------------------------------------------------ */

/** The numbers of a DiffieHellman. A key that is zero isn't there. */
class DhNumbers {
  private = 0n;
  public = 0n;

  constructor(readonly group: Group) {}

  get verifyError(): number {
    return checkGroup(this.group);
  }
}

const badGenerator = (): Error => opensslError("02800065", "dh", "bad generator");

function groupOfSize(bits: number, generator: number | BinaryLike): Group {
  if (bits < 2) throw opensslError("0280007E", "dh", "modulus too small");
  if (typeof generator !== "number") {
    throw nativeError(TypeError, "ERR_INVALID_ARG_TYPE", "Second argument must be an int32");
  }
  if (generator < 2) throw badGenerator();
  if (bits < MIN_BITS || bits > MAX_BITS) {
    throw nativeError(TypeError, "ERR_INVALID_ARG_VALUE", "Invalid DH parameters");
  }
  return makeGroup(bits, generator);
}

function groupWithPrime(prime: Uint8Array, generator: number | Uint8Array): Group {
  if (prime.length === 0) throw nativeError(Error, "ERR_CRYPTO_INVALID_STATE", "p is null");
  const g = typeof generator === "number" ? BigInt(generator) : toNumber(generator);
  if (g < 2n) throw badGenerator();
  return { p: toNumber(prime), g };
}

interface DhMethods {
  generateKeys(): Buffer;
  generateKeys(encoding: string): string;
  computeSecret(otherPublicKey: BinaryLike, inputEncoding?: Encoding): Buffer;
  computeSecret(otherPublicKey: BinaryLike, inputEncoding: Encoding, outputEncoding: string): string;
  getPrime(): Buffer;
  getPrime(encoding: string): string;
  getGenerator(): Buffer;
  getGenerator(encoding: string): string;
  getPublicKey(): Buffer;
  getPublicKey(encoding: string): string;
  getPrivateKey(): Buffer;
  getPrivateKey(encoding: string): string;
  readonly verifyError: number;
}

export interface DiffieHellmanGroup extends DhMethods {
  [kHandle]: Handle<DhNumbers>;
}

export interface DiffieHellman extends DiffieHellmanGroup {
  setPublicKey(key: BinaryLike, encoding?: string): this;
  setPrivateKey(key: BinaryLike, encoding?: string): this;
}

export interface DiffieHellmanConstructor {
  new (size: number, generator?: number): DiffieHellman;
  new (prime: BinaryLike, generator?: number | BinaryLike, generatorEncoding?: string): DiffieHellman;
  new (prime: string, encoding: string, generator?: number | BinaryLike, generatorEncoding?: string): DiffieHellman;
  prototype: any;
}

const DhHandle = handleClass<DhNumbers>("DiffieHellman");
const DhGroupHandle = handleClass<DhNumbers>("DiffieHellmanGroup");
const EcdhHandle = handleClass<EcdhKeys>("ECDH");

function setHandle(object: DiffieHellmanGroup, Handle: typeof DhHandle, group: Group): void {
  object[kHandle] = new Handle(new DhNumbers(group));
  Object.defineProperty(object, "verifyError", {
    value: object[kHandle].state.verifyError,
    enumerable: true,
  });
}

export const DiffieHellman = function (
  this: DiffieHellman,
  sizeOrKey: number | BinaryLike,
  keyEncoding?: any,
  generator?: any,
  genEncoding?: any,
) {
  if (!(this instanceof DiffieHellman)) {
    return new (DiffieHellman as any)(sizeOrKey, keyEncoding, generator, genEncoding);
  }
  requireSizeOrBytes(sizeOrKey, "sizeOrKey");
  if (keyEncoding && !encodingOf(keyEncoding) && keyEncoding !== "buffer") {
    genEncoding = generator;
    generator = keyEncoding;
    keyEncoding = undefined;
  }
  generator ||= 2;
  requireSizeOrBytes(generator, "generator");
  if (typeof generator === "string") generator = bytesOf(generator, "generator", genEncoding);
  setHandle(
    this,
    DhHandle,
    typeof sizeOrKey === "number"
      ? groupOfSize(sizeOrKey, generator)
      : groupWithPrime(
          bytesOf(sizeOrKey, "sizeOrKey", keyEncoding),
          typeof generator === "number" ? generator : bytesOf(generator as Bytes, "generator"),
        ),
  );
} as unknown as DiffieHellmanConstructor;

export const DiffieHellmanGroup = function (this: DiffieHellmanGroup, name: string) {
  if (!(this instanceof DiffieHellmanGroup)) return new DiffieHellmanGroup(name);
  if (typeof name !== "string") throw nativeError(TypeError, "ERR_INVALID_ARG_TYPE", "Group name must be a string");
  const group = findGroup(name);
  if (!group) throw nativeError(Error, "ERR_CRYPTO_UNKNOWN_DH_GROUP", "Unknown DH group");
  setHandle(this, DhGroupHandle, group);
} as unknown as { new (name: string): DiffieHellmanGroup; (name: string): DiffieHellmanGroup; prototype: any };

const methods = {
  generateKeys: function dhGenerateKeys(this: DiffieHellmanGroup, encoding?: Encoding): Output {
    const handle = this[kHandle].state;
    const { group } = handle;
    if (bitLength(group.p) < MIN_BITS) throw failed("Key generation failed");
    if (handle.private === 0n && !hasZeroKey.has(handle)) handle.private = newPrivateNumber(group);
    handle.public = power(group.g, handle.private, group.p);
    return encode(toBytes(handle.public), encoding);
  },

  computeSecret: function dhComputeSecret(
    this: DiffieHellmanGroup,
    key: BinaryLike,
    inEnc?: Encoding,
    outEnc?: Encoding,
  ): Output {
    const { group, private: own } = this[kHandle].state;
    const other = toNumber(bytesOf(key, "key", inEnc));
    const problem = checkPublicNumber(group, other);
    if (problem === "small") throw invalidKey("KEYLEN", "Supplied key is too small");
    if (problem) throw invalidKey("KEYTYPE", "Unspecified validation error");
    const bits = bitLength(group.p);
    // what OpenSSL doesn't want to do gives zeros, or nothing
    if (bits < MIN_BITS) return encode(new Uint8Array(Math.ceil(bits / 8)), outEnc);
    return encode((own !== 0n && sharedNumber(group, own, other)) || new Uint8Array(0), outEnc);
  },

  getPrime: function dhGetPrime(this: DiffieHellmanGroup, encoding?: Encoding): Output {
    return encode(toBytes(this[kHandle].state.group.p), encoding);
  },

  getGenerator: function dhGetGenerator(this: DiffieHellmanGroup, encoding?: Encoding): Output {
    return encode(toBytes(this[kHandle].state.group.g), encoding);
  },

  getPublicKey: function dhGetPublicKey(this: DiffieHellmanGroup, encoding?: Encoding): Output {
    const key = this[kHandle].state.public;
    if (key === 0n) throw missing("public key");
    return encode(toBytes(key), encoding);
  },

  getPrivateKey: function dhGetPrivateKey(this: DiffieHellmanGroup, encoding?: Encoding): Output {
    const key = this[kHandle].state.private;
    if (key === 0n) throw missing("private key");
    return encode(toBytes(key), encoding);
  },
};

// A private key that was set to zero: there isn't one, but no new one is made.
const hasZeroKey = new WeakSet<DhNumbers>();

Object.assign(DiffieHellmanGroup.prototype, methods);
Object.assign(DiffieHellman.prototype, methods, {
  setPublicKey(this: DiffieHellman, key: BinaryLike, encoding?: string): DiffieHellman {
    this[kHandle].state.public = toNumber(bytesOf(key, "key", encoding));
    return this;
  },

  setPrivateKey(this: DiffieHellman, key: BinaryLike, encoding?: string): DiffieHellman {
    const handle = this[kHandle].state;
    handle.private = toNumber(bytesOf(key, "key", encoding));
    if (handle.private === 0n) hasZeroKey.add(handle);
    else hasZeroKey.delete(handle);
    return this;
  },
});

export function createDiffieHellman(
  sizeOrKey: number | BinaryLike,
  keyEncoding?: unknown,
  generator?: unknown,
  genEncoding?: unknown,
): DiffieHellman {
  return new (DiffieHellman as any)(sizeOrKey, keyEncoding, generator, genEncoding);
}

export function createDiffieHellmanGroup(name: string): DiffieHellmanGroup {
  return new DiffieHellmanGroup(name);
}

/* ------------------------------------------------------------------ */
/*  On a curve                                                         */
/* ------------------------------------------------------------------ */

type PointFormat = "compressed" | "uncompressed" | "hybrid";

/** A point is uncompressed here, and the one at infinity a zero. */
class EcdhKeys {
  private: Uint8Array | undefined;
  public: Uint8Array | undefined;

  constructor(readonly curve: Curve) {}

  /** Whether the public key belongs to the private one. */
  get isValid(): boolean {
    const { curve, private: own, public: point } = this;
    if (!point || point.length === 1) return false;
    return !own || publicPoint(curve, own).every((byte, i) => byte === point[i]);
  }
}

function requireCurve(name: unknown): Curve {
  requireString(name, "curve");
  const curve = findCurve(name);
  // (OpenSSL's names only here, and not "P-256")
  if (curve?.name !== name) throw nativeError(TypeError, "ERR_CRYPTO_INVALID_CURVE", "Invalid EC curve name");
  return curve;
}

function readPoint(curve: Curve, bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length === 1 && bytes[0] === 0) return Uint8Array.of(0);
  try {
    return curve.point(bytes).toBytes(false);
  } catch {
    return undefined;
  }
}

function requireFormat(format: unknown): PointFormat {
  if (!format) return "uncompressed";
  if (format === "compressed" || format === "hybrid" || format === "uncompressed") return format;
  throw nodeError(TypeError, "ERR_CRYPTO_ECDH_INVALID_FORMAT", `Invalid ECDH format: ${format}`);
}

function writePoint(point: Uint8Array, format: PointFormat): Uint8Array {
  if (point.length === 1 || format === "uncompressed") return point;
  const isOdd = point[point.length - 1] & 1;
  const bytes = format === "compressed" ? point.slice(0, (point.length + 1) / 2) : point.slice();
  bytes[0] = (format === "compressed" ? 2 : 6) + isOdd;
  return bytes;
}

const unreadablePoint = (): Error => failed("Failed to convert Buffer to EC_POINT");

export interface ECDH {
  generateKeys(): Buffer;
  generateKeys(encoding: Encoding, format?: PointFormat): string;
  computeSecret(otherPublicKey: BinaryLike, inputEncoding?: Encoding): Buffer;
  computeSecret(otherPublicKey: BinaryLike, inputEncoding: Encoding, outputEncoding: string): string;
  getPrivateKey(): Buffer;
  getPrivateKey(encoding: string): string;
  getPublicKey(encoding?: null, format?: PointFormat): Buffer;
  getPublicKey(encoding: string, format?: PointFormat): string;
  setPublicKey(key: BinaryLike, encoding?: string): this;
  setPrivateKey(key: BinaryLike, encoding?: string): this;
  [kHandle]: Handle<EcdhKeys>;
}

export interface EcdhConstructor {
  new (curve: string): ECDH;
  (curve: string): ECDH;
  prototype: any;
  convertKey(
    key: BinaryLike,
    curve: string,
    inputEncoding?: Encoding,
    outputEncoding?: Encoding,
    format?: PointFormat,
  ): Output;
}

export const ECDH = function (this: ECDH, curve: string) {
  if (!(this instanceof ECDH)) return new ECDH(curve);
  this[kHandle] = new EcdhHandle(new EcdhKeys(requireCurve(curve)));
} as unknown as EcdhConstructor;

Object.assign(ECDH.prototype, {
  computeSecret: function dhComputeSecret(this: ECDH, key: BinaryLike, inEnc?: Encoding, outEnc?: Encoding): Output {
    const bytes = bytesOf(key, "key", inEnc);
    const handle = this[kHandle].state;
    if (!handle.isValid) throw invalidKey("KEYPAIR", "Invalid key pair");
    const point = readPoint(handle.curve, bytes);
    if (!point) {
      throw nodeError(Error, "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY", "Public key is not valid for specified curve");
    }
    if (!handle.private || point.length === 1) throw failed("Failed to compute ECDH key");
    return encode(multiplyPoint(handle.curve, handle.private, point), outEnc);
  },

  setPrivateKey(this: ECDH, key: BinaryLike, encoding?: string): ECDH {
    const handle = this[kHandle].state;
    const number = toNumber(bytesOf(key, "key", encoding));
    if (number === 0n || number >= handle.curve.order) {
      throw invalidKey("KEYTYPE", "Private key is not valid for specified curve.");
    }
    handle.private = toBytes(number);
    handle.public = publicPoint(handle.curve, handle.private);
    return this;
  },

  setPublicKey(this: ECDH, key: BinaryLike, encoding?: string): ECDH {
    const handle = this[kHandle].state;
    const point = readPoint(handle.curve, bytesOf(key, "key", encoding));
    if (!point) throw unreadablePoint();
    handle.public = point;
    return this;
  },

  getPrivateKey: function dhGetPrivateKey(this: ECDH, encoding?: Encoding): Output {
    const key = this[kHandle].state.private;
    if (!key) throw failed("Failed to get ECDH private key");
    return encode(Uint8Array.from(key), encoding);
  },

  generateKeys(this: ECDH, encoding?: Encoding, format?: PointFormat): Output {
    const handle = this[kHandle].state;
    handle.private = toBytes(toNumber(newScalar(handle.curve)));
    handle.public = publicPoint(handle.curve, handle.private);
    return this.getPublicKey(encoding as string, format);
  },

  getPublicKey(this: ECDH, encoding?: Encoding, format?: PointFormat): Output {
    const form = requireFormat(format);
    const key = this[kHandle].state.public;
    if (!key) throw failed("Failed to get ECDH public key");
    return encode(Uint8Array.from(writePoint(key, form)), encoding);
  },
});

ECDH.convertKey = function convertKey(key, curve, inEnc, outEnc, format) {
  requireString(curve, "curve");
  const bytes = bytesOf(key, "key", inEnc);
  const form = requireFormat(format);
  if (bytes.length === 0) return "";
  const point = readPoint(requireCurve(curve), bytes);
  if (!point) throw unreadablePoint();
  return encode(Uint8Array.from(writePoint(point, form)), outEnc);
};

export function createECDH(curve: string): ECDH {
  return new ECDH(curve);
}

/* ------------------------------------------------------------------ */
/*  With keys                                                          */
/* ------------------------------------------------------------------ */

const TYPES = ["dh", "ec", "x448", "x25519"];

export function diffieHellman(options: { privateKey: KeyObject; publicKey: KeyObject }): Buffer {
  requireObject(options, "options");
  const { privateKey, publicKey } = options;
  if (!isKeyObject(privateKey)) throw invalidArgValue("options.privateKey", privateKey);
  if (!isKeyObject(publicKey)) throw invalidArgValue("options.publicKey", publicKey);
  const wrongKind = (kind: string, expected: string): Error =>
    nodeError(
      TypeError,
      "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
      `Invalid key object type ${kind}, expected ${expected}.`,
    );
  if (privateKey.type !== "private") throw wrongKind(privateKey.type, "private");
  if (publicKey.type === "secret") throw wrongKind("secret", "private or public");
  const own = (privateKey as PrivateKeyObject).asymmetricKeyType;
  const other = (publicKey as PublicKeyObject).asymmetricKeyType;
  if (own !== other || !TYPES.includes(own)) {
    throw nodeError(
      Error,
      "ERR_CRYPTO_INCOMPATIBLE_KEY",
      `Incompatible key types for Diffie-Hellman: ${own} and ${other}`,
    );
  }
  const secret = agree(privateKey[kHandle].data as AsymmetricKey, publicKey[kHandle].data as AsymmetricKey);
  if (!secret) throw opensslError("1C8000A4", "provider", "failed during derivation");
  return toBuffer(secret);
}
