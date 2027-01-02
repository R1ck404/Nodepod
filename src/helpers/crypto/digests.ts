// The digests of node:crypto, by any of the names that OpenSSL has for them.

import { blake2b, blake2s } from "@noble/hashes/blake2";
import { hmac } from "@noble/hashes/hmac";
import { md5, ripemd160, sha1 } from "@noble/hashes/legacy";
import { sha224, sha256, sha384, sha512, sha512_224, sha512_256 } from "@noble/hashes/sha2";
import { sha3_224, sha3_256, sha3_384, sha3_512, shake128, shake256 } from "@noble/hashes/sha3";

export interface RunningDigest {
  update(data: Uint8Array): unknown;
  digest(): Uint8Array;
  clone(): RunningDigest;
  destroy(): void;
}

export interface Digest {
  name: string;
  /** In bytes; with `isXof` any other number is possible too. */
  size: number;
  isXof: boolean;
  /** Its identifier in certificates and keys. */
  oid: string;
  create(size?: number): RunningDigest;
}

type NobleHash = {
  (data: Uint8Array, options?: object): Uint8Array;
  outputLen: number;
  blockLen: number;
  create(options?: object): RunningDigest;
};

const noble = (hash: unknown): NobleHash => hash as NobleHash;
const NIST = "2.16.840.1.101.3.4.2.";
const DIGESTS: Record<string, [hash: NobleHash, oid: string]> = {
  md5: [noble(md5), "1.2.840.113549.2.5"],
  ripemd160: [noble(ripemd160), "1.3.36.3.2.1"],
  sha1: [noble(sha1), "1.3.14.3.2.26"],
  sha224: [noble(sha224), `${NIST}4`],
  sha256: [noble(sha256), `${NIST}1`],
  sha384: [noble(sha384), `${NIST}2`],
  sha512: [noble(sha512), `${NIST}3`],
  "sha512-224": [noble(sha512_224), `${NIST}5`],
  "sha512-256": [noble(sha512_256), `${NIST}6`],
  "sha3-224": [noble(sha3_224), `${NIST}7`],
  "sha3-256": [noble(sha3_256), `${NIST}8`],
  "sha3-384": [noble(sha3_384), `${NIST}9`],
  "sha3-512": [noble(sha3_512), `${NIST}10`],
  blake2b512: [noble(blake2b), "1.3.6.1.4.1.1722.12.2.1.16"],
  blake2s256: [noble(blake2s), "1.3.6.1.4.1.1722.12.2.2.8"],
  shake128: [noble(shake128), `${NIST}11`],
  shake256: [noble(shake256), `${NIST}12`],
};

/** What getHashes() gives: as Node's, without SM3 and the digests of SSL 3. */
export const DIGEST_NAMES = [
  "RSA-MD5", "RSA-RIPEMD160", "RSA-SHA1", "RSA-SHA1-2", "RSA-SHA224", "RSA-SHA256", "RSA-SHA3-224", "RSA-SHA3-256",
  "RSA-SHA3-384", "RSA-SHA3-512", "RSA-SHA384", "RSA-SHA512", "RSA-SHA512/224", "RSA-SHA512/256", "blake2b512",
  "blake2s256", "id-rsassa-pkcs1-v1_5-with-sha3-224", "id-rsassa-pkcs1-v1_5-with-sha3-256",
  "id-rsassa-pkcs1-v1_5-with-sha3-384", "id-rsassa-pkcs1-v1_5-with-sha3-512", "md5", "md5WithRSAEncryption", "ripemd",
  "ripemd160", "ripemd160WithRSA", "rmd160", "sha1", "sha1WithRSAEncryption", "sha224", "sha224WithRSAEncryption",
  "sha256", "sha256WithRSAEncryption", "sha3-224", "sha3-256", "sha3-384", "sha3-512", "sha384",
  "sha384WithRSAEncryption", "sha512", "sha512-224", "sha512-224WithRSAEncryption", "sha512-256",
  "sha512-256WithRSAEncryption", "sha512WithRSAEncryption", "shake128", "shake256",
];

// (names are looked up for every hash that is made: etags, module caches)
const byName = new Map<string, Digest | undefined>();

function lookUp(name: string): Digest | undefined {
  const plain = name
    .toLowerCase()
    .replace(/^(?:rsa-|id-rsassa-pkcs1-v1_5-with-)/, "")
    .replace(/withrsa(?:encryption)?$/, "")
    .replace("/", "-")
    .replace(/^sha1-2$/, "sha1")
    .replace(/^sha2?-(?=(?:1|224|256|384|512)(?:$|-))/, "sha")
    .replace(/^(?:ripemd|rmd160|ripemd-160)$/, "ripemd160")
    .replace(/^(shake|blake2[bs])-/, "$1");
  if (!Object.hasOwn(DIGESTS, plain)) return undefined;
  const [hash, oid] = DIGESTS[plain];
  const isXof = plain.startsWith("shake");
  return {
    name: plain,
    size: hash.outputLen,
    isXof,
    oid,
    create: (size) => hash.create(isXof && size !== undefined ? { dkLen: size } : undefined),
  };
}

export function findDigest(name: string): Digest | undefined {
  if (byName.has(name)) return byName.get(name);
  const found = lookUp(name);
  if (byName.size < 64) byName.set(name, found);
  return found;
}

export function digestWithOid(oid: string): Digest | undefined {
  const name = Object.keys(DIGESTS).find((key) => DIGESTS[key][1] === oid);
  return name && findDigest(name) || undefined;
}

/** For the functions of noble that take one. */
export const nobleHash = (digest: Digest): object => DIGESTS[digest.name][0];

export function digestOf(digest: Digest, ...parts: Uint8Array[]): Uint8Array {
  const running = digest.create();
  for (const part of parts) running.update(part);
  return running.digest();
}

export function createMac(digest: Digest, key: Uint8Array): RunningDigest {
  return hmac.create(nobleHash(digest) as never, key) as RunningDigest;
}
