// Elliptic curves. The arithmetic is that of @noble/curves. Its own curves do
// a lot of work when they're loaded, which would be when any process starts,
// so here each is set up at its first use.

import { eddsa, edwards } from "@noble/curves/abstract/edwards";
import { Field } from "@noble/curves/abstract/modular";
import { montgomery } from "@noble/curves/abstract/montgomery";
import { weierstrassN } from "@noble/curves/abstract/weierstrass";
import { sha512 } from "@noble/hashes/sha2";
import { shake256 } from "@noble/hashes/sha3";
import { inverse, power, randomBelow, toBytes, toNumber } from "./numbers.js";

/* ------------------------------------------------------------------ */
/*  y² = x³ + ax + b                                                   */
/* ------------------------------------------------------------------ */

// (what is used of noble's points)
interface Point {
  toBytes(isCompressed: boolean): Uint8Array;
  toAffine(): { x: bigint; y: bigint };
  multiply(scalar: bigint): Point;
  multiplyUnsafe(scalar: bigint): Point;
  add(other: Point): Point;
  is0(): boolean;
  precompute(windowSize: number, isLazy: boolean): Point;
}

export interface Curve {
  name: string;
  oid: string;
  /** Its name in a JSON Web Key, if it has one. */
  jwk?: string;
  /** The length of a coordinate, and that of a private key. */
  size: number;
  order: bigint;
  base: Point;
  /** From a compressed, uncompressed or hybrid point; throws if it isn't on the curve. */
  point(bytes: Uint8Array): Point;
}

type Parameters = [oid: string, p: string, a: string, b: string, base: string, order: string, seed?: string];

const F = (count: number): string => "f".repeat(count);
const PARAMETERS: Record<string, Parameters> = {
  prime192v1: [
    "1.2.840.10045.3.1.1",
    `${F(31)}e${F(16)}`,
    `${F(31)}e${F(15)}c`,
    "64210519e59c80e70fa7e9ab72243049feb8deecc146b9b1",
    "188da80eb03090f67cbf20eb43a18800f4ff0afd82ff101207192b95ffc8da78631011ed6b24cdd573f977a11e794811",
    `${F(24)}99def836146bc9b1b4d22831`,
    "3045ae6fc8422f64ed579528d38120eae12196d5",
  ],
  secp224r1: [
    "1.3.132.0.33",
    `${F(32)}000000000000000000000001`,
    `${F(31)}e${F(23)}e`,
    "b4050a850c04b3abf54132565044b0b7d7bfd8ba270b39432355ffb4",
    "b70e0cbd6bb4bf7f321390b94a03c1d356c21122343280d6115c1d21bd376388b5f723fb4c22dfe6cd4375a05a07476444d5819985007e34",
    `${F(28)}16a2e0b8f03e13dd29455c5c2a3d`,
    "bd71344799d5c7fcdc45b59fa3b9ab8f6a948bc5",
  ],
  prime256v1: [
    "1.2.840.10045.3.1.7",
    `ffffffff00000001${"0".repeat(24)}${F(24)}`,
    `ffffffff00000001${"0".repeat(24)}${F(23)}c`,
    "5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b",
    "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296" +
      "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5",
    "ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551",
    "c49d360886e704936a6678e1139d26b7819f7e90",
  ],
  secp256k1: [
    "1.3.132.0.10",
    `${F(55)}efffffc2f`,
    "0",
    "7",
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798" +
      "483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8",
    `${F(31)}ebaaedce6af48a03bbfd25e8cd0364141`,
  ],
  secp384r1: [
    "1.3.132.0.34",
    `${F(63)}effffffff0000000000000000ffffffff`,
    `${F(63)}effffffff0000000000000000fffffffc`,
    "b3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aef",
    "aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7" +
      "3617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5f",
    `${F(48)}c7634d81f4372ddf581a0db248b0a77aecec196accc52973`,
    "a335926aa319a27a1d00896a6773a4827acdac73",
  ],
  secp521r1: [
    "1.3.132.0.35",
    `1${F(130)}`,
    `1${F(129)}c`,
    "51953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34" +
      "f1ef451fd46b503f00",
    "00c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a" +
      "429bf97e7e31c2e5bd66011839296a789a3bc0045c8a5fb42c7d1bd998f54449579b446817afbd17273e662c97ee72995ef42640c550b901" +
      "3fad0761353c7086a272c24088be94769fd16650",
    `1${F(65)}a51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409`,
    "d09e8800291cb85396cc6717393284aaa0da64ba",
  ],
  brainpoolP256r1: [
    "1.3.36.3.3.2.8.1.1.7",
    "a9fb57dba1eea9bc3e660a909d838d726e3bf623d52620282013481d1f6e5377",
    "7d5a0975fc2c3057eef67530417affe7fb8055c126dc5c6ce94a4b44f330b5d9",
    "26dc5c6ce94a4b44f330b5d9bbd77cbf958416295cf7e1ce6bccdc18ff8c07b6",
    "8bd2aeb9cb7e57cb2c4b482ffc81b7afb9de27e1e3bd23c23a4453bd9ace3262" +
      "547ef835c3dac4fd97f8461a14611dc9c27745132ded8e545c1d54c72f046997",
    "a9fb57dba1eea9bc3e660a909d838d718c397aa3b561a6f7901e0e82974856a7",
  ],
  brainpoolP384r1: [
    "1.3.36.3.3.2.8.1.1.11",
    "8cb91e82a3386d280f5d6f7e50e641df152f7109ed5456b412b1da197fb71123acd3a729901d1a71874700133107ec53",
    "7bc382c63d8c150c3c72080ace05afa0c2bea28e4fb22787139165efba91f90f8aa5814a503ad4eb04a8c7dd22ce2826",
    "04a8c7dd22ce28268b39b55416f0447c2fb77de107dcd2a62e880ea53eeb62d57cb4390295dbc9943ab78696fa504c11",
    "1d1c64f068cf45ffa2a63a81b7c13f6b8847a3e77ef14fe3db7fcafe0cbd10e8e826e03436d646aaef87b2e247d4af1e" +
      "8abe1d7520f9c2a45cb1eb8e95cfd55262b70b29feec5864e19c054ff99129280e4646217791811142820341263c5315",
    "8cb91e82a3386d280f5d6f7e50e641df152f7109ed5456b31f166e6cac0425a7cf3ab6af6b7fc3103b883202e9046565",
  ],
  brainpoolP512r1: [
    "1.3.36.3.3.2.8.1.1.13",
    "aadd9db8dbe9c48b3fd4e6ae33c9fc07cb308db3b3c9d20ed6639cca703308717d4d9b009bc66842aecda12ae6a380e62881ff2f2d82c685" +
      "28aa6056583a48f3",
    "7830a3318b603b89e2327145ac234cc594cbdd8d3df91610a83441caea9863bc2ded5d5aa8253aa10a2ef1c98b9ac8b57f1117a72bf2c7b9" +
      "e7c1ac4d77fc94ca",
    "3df91610a83441caea9863bc2ded5d5aa8253aa10a2ef1c98b9ac8b57f1117a72bf2c7b9e7c1ac4d77fc94cadc083e67984050b75ebae5dd" +
      "2809bd638016f723",
    "81aee4bdd82ed9645a21322e9c4c6a9385ed9f70b5d916c1b43b62eef4d0098eff3b1f78e2d0d48d50d1687b93b97d5f7c6d5047406a5e68" +
      "8b352209bcb9f8227dde385d566332ecc0eabfa9cf7822fdf209f70024a57b1aa000c55b881f8111b2dcde494a5f485e5bca4bd88a2763ae" +
      "d1ca2b2fa8f0540678cd1e0f3ad80892",
    "aadd9db8dbe9c48b3fd4e6ae33c9fc07cb308db3b3c9d20ed6639cca70330870553e5c414ca92619418661197fac10471db1d381085ddadd" +
      "b58796829ca90069",
  ],
};

const OTHER_NAMES: Record<string, string> = {
  "P-192": "prime192v1",
  "P-224": "secp224r1",
  "P-256": "prime256v1",
  "P-384": "secp384r1",
  "P-521": "secp521r1",
};
const JWK_NAMES: Record<string, string> = {
  prime256v1: "P-256",
  secp256k1: "secp256k1",
  secp384r1: "P-384",
  secp521r1: "P-521",
};

export const CURVE_NAMES = Object.keys(PARAMETERS).sort();

const curves = new Map<string, Curve>();

/** A curve by any of its names, or undefined. */
export function findCurve(name: string): Curve | undefined {
  const plain = OTHER_NAMES[name] ?? name;
  const known = curves.get(plain);
  if (known) return known;
  if (!Object.hasOwn(PARAMETERS, plain)) return undefined;
  const [oid, p, a, b, base, n] = PARAMETERS[plain];
  const half = base.length / 2;
  const PointClass = weierstrassN({
    p: BigInt(`0x${p}`),
    a: BigInt(`0x${a}`),
    b: BigInt(`0x${b}`),
    n: BigInt(`0x${n}`),
    h: 1n,
    Gx: BigInt(`0x${base.slice(0, half)}`),
    Gy: BigInt(`0x${base.slice(half)}`),
  });
  const curve: Curve = {
    name: plain,
    oid,
    jwk: JWK_NAMES[plain],
    size: half / 2,
    order: BigInt(`0x${n}`),
    // (the table of multiples of it is made at its first use)
    base: PointClass.BASE.precompute(6, true) as unknown as Point,
    point(bytes) {
      // the hybrid form has the sign of y in front of both coordinates
      if ((bytes[0] === 6 || bytes[0] === 7) && bytes.length === half + 1 && (bytes[half] & 1) === (bytes[0] & 1)) {
        bytes = Uint8Array.from(bytes);
        bytes[0] = 4;
      }
      const point = PointClass.fromBytes(bytes);
      point.assertValidity();
      return point as unknown as Point;
    },
  };
  curves.set(plain, curve);
  return curve;
}

export const curveWithOid = (oid: string): Curve | undefined =>
  findCurve(Object.keys(PARAMETERS).find((name) => PARAMETERS[name][0] === oid) ?? "");

/** A curve is known by its numbers too. */
export function curveWithParameters(p: bigint, a: bigint, b: bigint, order: bigint, base: Uint8Array): Curve | undefined {
  const name = Object.keys(PARAMETERS).find((key) => {
    const numbers = PARAMETERS[key].slice(1, 4).map((hex) => BigInt(`0x${hex}`));
    return numbers[0] === p && numbers[1] === a && numbers[2] === b && BigInt(`0x${PARAMETERS[key][5]}`) === order;
  });
  const curve = name ? findCurve(name) : undefined;
  // (the base can be a compressed point)
  const isSame = curve && curve.point(base).toBytes(true).every((byte, i) => byte === curve.base.toBytes(true)[i]);
  return isSame ? curve : undefined;
}

export function explicitParameters({ name, size, order, base }: Curve): {
  p: bigint;
  a: Uint8Array;
  b: Uint8Array;
  seed?: Uint8Array;
  base: Uint8Array;
  order: bigint;
} {
  const [, p, a, b, , , seed] = PARAMETERS[name];
  const number = (hex: string): bigint => BigInt(`0x${hex}`);
  return {
    p: number(p),
    a: toBytes(number(a), size),
    b: toBytes(number(b), size),
    seed: seed ? toBytes(number(seed), 20) : undefined,
    base: base.toBytes(false),
    order,
  };
}

export const curveWithJwkName = (name: string): Curve | undefined =>
  findCurve(Object.keys(JWK_NAMES).find((key) => JWK_NAMES[key] === name) ?? "");

export const newScalar = (curve: Curve): Uint8Array => toBytes(randomBelow(curve.order), scalarSize(curve));
export const scalarSize = (curve: Curve): number => Math.ceil(curve.order.toString(16).length / 2);

/** The public key of a private one, uncompressed. */
export const publicPoint = (curve: Curve, scalar: Uint8Array): Uint8Array =>
  curve.base.multiply(toNumber(scalar)).toBytes(false);

/** The shared secret: the x of a point times a private key. */
export const multiplyPoint = (curve: Curve, scalar: Uint8Array, point: Uint8Array): Uint8Array =>
  toBytes(curve.point(point).multiply(toNumber(scalar)).toAffine().x, curve.size);

/** As many of the first bits of a hash as the order has. */
export function hashToNumber(hash: Uint8Array, order: bigint): bigint {
  const extra = hash.length * 8 - order.toString(2).length;
  const value = toNumber(hash);
  return extra > 0 ? value >> BigInt(extra) : value;
}

export type Signature = [r: bigint, s: bigint];

export function signOnCurve(curve: Curve, hash: Uint8Array, scalar: Uint8Array): Signature {
  const n = curve.order;
  const z = hashToNumber(hash, n);
  while (true) {
    const k = randomBelow(n);
    const r = curve.base.multiply(k).toAffine().x % n;
    const s = (inverse(k, n)! * ((z + r * toNumber(scalar)) % n)) % n;
    if (r !== 0n && s !== 0n) return [r, s];
  }
}

export function verifyOnCurve(curve: Curve, hash: Uint8Array, [r, s]: Signature, point: Uint8Array): boolean {
  const n = curve.order;
  if (r <= 0n || r >= n || s <= 0n || s >= n) return false;
  const w = inverse(s, n)!;
  const a = curve.base.multiplyUnsafe((hashToNumber(hash, n) * w) % n);
  const sum = a.add(curve.point(point).multiplyUnsafe((r * w) % n));
  return !sum.is0() && sum.toAffine().x % n === r;
}

/* ------------------------------------------------------------------ */
/*  Ed25519, Ed448, X25519 and X448                                    */
/* ------------------------------------------------------------------ */

export type FixedCurve = "ed25519" | "ed448" | "x25519" | "x448";

export const FIXED_CURVES: Record<FixedCurve, { oid: string; jwk: string; size: number }> = {
  x25519: { oid: "1.3.101.110", jwk: "X25519", size: 32 },
  x448: { oid: "1.3.101.111", jwk: "X448", size: 56 },
  ed25519: { oid: "1.3.101.112", jwk: "Ed25519", size: 32 },
  ed448: { oid: "1.3.101.113", jwk: "Ed448", size: 57 },
};

interface Edwards {
  getPublicKey(secret: Uint8Array): Uint8Array;
  sign(message: Uint8Array, secret: Uint8Array): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, key: Uint8Array, options: { zip215: boolean }): boolean;
}
interface Montgomery {
  scalarMult(secret: Uint8Array, key: Uint8Array): Uint8Array;
  scalarMultBase(secret: Uint8Array): Uint8Array;
}

const P25519 = 2n ** 255n - 19n;
const P448 = 2n ** 448n - 2n ** 224n - 1n;

function clamp25519(bytes: Uint8Array): Uint8Array {
  bytes[0] &= 248;
  bytes[31] = (bytes[31] & 127) | 64;
  return bytes;
}

function clamp448(bytes: Uint8Array): Uint8Array {
  bytes[0] &= 252;
  bytes[55] |= 128;
  // (the 57th byte of an Ed448 key)
  if (bytes.length > 56) bytes[56] = 0;
  return bytes;
}

/** √(u / v), if there is one (RFC 8032, 5.1.3 and 5.2.3). */
function rootOfRatio(p: bigint): (u: bigint, v: bigint) => { isValid: boolean; value: bigint } {
  const times = (...values: bigint[]): bigint => values.reduce((product, value) => (product * value) % p, 1n);
  const isSmall = p === P25519;
  const turn = isSmall ? power(2n, (p - 1n) / 4n, p) : 0n;
  return (u, v) => {
    const v3 = times(v, v, v);
    let value = isSmall
      ? times(u, v3, power(times(u, v3, v3, v), (p - 5n) / 8n, p))
      : times(u, u, u, v, power(times(u, u, u, u, u, v3), (p - 3n) / 4n, p));
    const square = times(v, value, value);
    const wanted = ((u % p) + p) % p;
    let isValid = square === wanted;
    if (isSmall && !isValid && square === (p - wanted) % p) {
      value = times(value, turn);
      isValid = true;
    }
    return { isValid, value: value & 1n ? p - value : value };
  };
}

function once<T>(make: () => T): () => T {
  let made: T | undefined;
  return () => (made ??= make());
}

const ed25519 = once(() => {
  const p = P25519;
  const Point = edwards(
    {
      p,
      n: 2n ** 252n + 27742317777372353535851937790883648493n,
      h: 8n,
      a: p - 1n,
      d: 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3n,
      Gx: 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an,
      Gy: 0x6666666666666666666666666666666666666666666666666666666666666658n,
    },
    { uvRatio: rootOfRatio(p) },
  );
  return eddsa(Point, sha512 as never, { adjustScalarBytes: clamp25519 }) as unknown as Edwards;
});

const ed448 = once(() => {
  const p = P448;
  const options = { BITS: 456, isLE: true } as const;
  const n = 2n ** 446n - 13818066809895115352007386748515426880336692474882178609894547503885n;
  const Point = edwards(
    {
      p,
      n,
      h: 4n,
      a: 1n,
      d: p - 39081n,
      Gx: 0x4f1970c66bed0ded221d15a622bf36da9e146570470f1767ea6de324a3d3a46412ae1af72ab66511433b80e18b00938e2626a82bc70cc05en,
      Gy: 0x693f46716eb6bc248876203756c9c7624bea73736ca3984087789c1e05a0c2d73ad3ff1ce67c39c4fdbd132c4ed7c8ad9808795bf230fa14n,
    },
    { Fp: Field(p, options), Fn: Field(n, options), uvRatio: rootOfRatio(p) } as never,
  );
  const hash = Object.assign((data: Uint8Array) => shake256(data, { dkLen: 114 }), {
    outputLen: 114,
    blockLen: 136,
    create: () => shake256.create({ dkLen: 114 }),
  });
  const label = new TextEncoder().encode("SigEd448");
  return eddsa(Point, hash as never, {
    adjustScalarBytes: clamp448,
    domain(data: Uint8Array, context: Uint8Array, isPrehashed: boolean) {
      const whole = new Uint8Array(10 + context.length + data.length);
      whole.set(label);
      whole.set([isPrehashed ? 1 : 0, context.length], 8);
      whole.set(context, 10);
      whole.set(data, 10 + context.length);
      return whole;
    },
  } as never) as unknown as Edwards;
});

const x25519 = once(
  () =>
    montgomery({
      P: P25519,
      type: "x25519",
      powPminus2: (x: bigint) => power(x, P25519 - 2n, P25519),
      adjustScalarBytes: clamp25519,
    }) as unknown as Montgomery,
);

const x448 = once(
  () =>
    montgomery({
      P: P448,
      type: "x448",
      powPminus2: (x: bigint) => power(x, P448 - 2n, P448),
      adjustScalarBytes: clamp448,
    }) as unknown as Montgomery,
);

const edwardsCurve = (name: string): Edwards => (name === "ed448" ? ed448() : ed25519());
const montgomeryCurve = (name: string): Montgomery => (name === "x448" ? x448() : x25519());

export const publicKeyOf = (name: FixedCurve, secret: Uint8Array): Uint8Array =>
  name.startsWith("ed") ? edwardsCurve(name).getPublicKey(secret) : montgomeryCurve(name).scalarMultBase(secret);

export const signEdwards = (name: FixedCurve, message: Uint8Array, secret: Uint8Array): Uint8Array =>
  edwardsCurve(name).sign(message, secret);

export function verifyEdwards(name: FixedCurve, message: Uint8Array, signature: Uint8Array, key: Uint8Array): boolean {
  try {
    return edwardsCurve(name).verify(signature, message, key, { zip215: false });
  } catch {
    // one of them isn't a point, or has the wrong length
    return false;
  }
}

export const sharedSecret = (name: FixedCurve, secret: Uint8Array, key: Uint8Array): Uint8Array =>
  montgomeryCurve(name).scalarMult(secret, key);
