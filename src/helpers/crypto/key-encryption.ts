// Keys that are encrypted with a password: PKCS#8 (RFC 8018), and the older
// way that has the cipher in the headers of the PEM form.

import { pbkdf2 } from "@noble/hashes/pbkdf2";
import { scrypt } from "@noble/hashes/scrypt";
import { bytesToHex } from "../byte-encoding.js";
import { cipherInfo, RunningCipher } from "./ciphers.js";
import { type Der, encodeOid, integer, NULL, octets, sequence, TAG } from "./der.js";
import { type Digest, digestOf, digestWithOid, findDigest, nobleHash } from "./digests.js";
import { opensslError, unsupported } from "./errors.js";
import { randomBytes } from "./numbers.js";

const PBES2 = "1.2.840.113549.1.5.13";
const PBKDF2 = "1.2.840.113549.1.5.12";
const SCRYPT = "1.3.6.1.4.1.11591.4.11";
/** Of PKCS#12, which older versions of OpenSSL and Java make. */
const SHA1_AND_TRIPLE_DES = "1.2.840.113549.1.12.1.3";

const NIST_AES = "2.16.840.1.101.3.4.1.";
const CIPHERS: Record<string, string> = {
  "des-ede3-cbc": "1.2.840.113549.3.7",
  "aes-128-ecb": `${NIST_AES}1`,
  "aes-128-cbc": `${NIST_AES}2`,
  "aes-128-ofb": `${NIST_AES}3`,
  "aes-128-cfb": `${NIST_AES}4`,
  "aes-192-ecb": `${NIST_AES}21`,
  "aes-192-cbc": `${NIST_AES}22`,
  "aes-192-ofb": `${NIST_AES}23`,
  "aes-192-cfb": `${NIST_AES}24`,
  "aes-256-ecb": `${NIST_AES}41`,
  "aes-256-cbc": `${NIST_AES}42`,
  "aes-256-ofb": `${NIST_AES}43`,
  "aes-256-cfb": `${NIST_AES}44`,
};

/** HMAC with a digest, as PBKDF2 has it; SHA-1 if it isn't given. */
const MACS: Record<string, string> = {
  "1.2.840.113549.2.7": "sha1",
  "1.2.840.113549.2.8": "sha224",
  "1.2.840.113549.2.9": "sha256",
  "1.2.840.113549.2.10": "sha384",
  "1.2.840.113549.2.11": "sha512",
};

export const derivePbkdf2 = (digest: Digest, password: Uint8Array, salt: Uint8Array, rounds: number, length: number) =>
  pbkdf2(nobleHash(digest) as never, password, salt, { c: rounds, dkLen: length });

function run(name: string, key: Uint8Array, iv: Uint8Array | null, data: Uint8Array, isEncrypting: boolean): Uint8Array {
  const cipher = new RunningCipher(name, key, iv, isEncrypting, -1);
  const start = cipher.update(data);
  const end = cipher.final();
  const whole = new Uint8Array(start.length + end.length);
  whole.set(start);
  whole.set(end, start.length);
  return whole;
}

/* ------------------------------------------------------------------ */
/*  PKCS#8                                                             */
/* ------------------------------------------------------------------ */

/** The key inside an EncryptedPrivateKeyInfo, whose two items these are. */
export function decryptPkcs8([algorithm, encrypted]: Der[], password: Uint8Array): Uint8Array {
  const [oid, parameters] = algorithm.items;
  if (oid.oid === SHA1_AND_TRIPLE_DES) {
    const [salt, rounds] = parameters.items;
    const derive = (purpose: number, length: number): Uint8Array =>
      derivePkcs12(password, salt.bytes, Number(rounds.number), purpose, length);
    return run("des-ede3-cbc", derive(1, 24), derive(2, 8), encrypted.bytes, false);
  }
  if (oid.oid !== PBES2) throw unsupported();
  const [derivation, cipher] = parameters.items;
  const [cipherOid, iv] = cipher.items;
  const name = Object.keys(CIPHERS).find((key) => CIPHERS[key] === cipherOid.oid);
  if (!name) throw unsupported();
  const key = deriveKey(derivation.items, password, cipherInfo(name)!.keyLength);
  return run(name, key, iv?.tag === TAG.octets ? iv.bytes : null, encrypted.bytes, false);
}

function deriveKey([oid, parameters]: Der[], password: Uint8Array, length: number): Uint8Array {
  const [salt, ...rest] = parameters.items;
  if (oid.oid === SCRYPT) {
    const [N, r, p] = rest.map((item) => Number(item.number));
    return scrypt(password, salt.bytes, { N, r, p, dkLen: length });
  }
  if (oid.oid !== PBKDF2) throw unsupported();
  const mac = rest.find((item) => item.tag === TAG.sequence);
  const digest = findDigest(mac ? MACS[mac.items[0].oid] ?? "" : "sha1");
  if (!digest) throw unsupported();
  return derivePbkdf2(digest, password, salt.bytes, Number(rest[0].number), length);
}

/** RFC 7292, appendix B: with SHA-1, and `purpose` 1 for a key and 2 for an IV. */
function derivePkcs12(password: Uint8Array, salt: Uint8Array, rounds: number, purpose: number, length: number): Uint8Array {
  const sha1 = findDigest("sha1")!;
  // the password as UTF-16, with a 0 at its end
  const text = new TextDecoder().decode(password);
  const wide = new Uint8Array(2 * text.length + 2);
  for (let i = 0; i < text.length; i++) wide.set([text.charCodeAt(i) >> 8, text.charCodeAt(i)], 2 * i);
  const repeat = (bytes: Uint8Array): Uint8Array =>
    new Uint8Array(64 * Math.ceil(bytes.length / 64)).map((_, i) => bytes[i % bytes.length]);
  const start = new Uint8Array(64).fill(purpose);
  const blocks = [...repeat(salt), ...repeat(wide)];
  const key = new Uint8Array(Math.ceil(length / 20) * 20);
  for (let at = 0; at < length; at += 20) {
    let hash = digestOf(sha1, start, new Uint8Array(blocks));
    for (let i = 1; i < rounds; i++) hash = digestOf(sha1, hash);
    key.set(hash, at);
    for (let block = 0; block < blocks.length; block += 64) {
      let carry = 1;
      for (let i = 63; i >= 0; i--) {
        carry += blocks[block + i] + hash[i % 20];
        blocks[block + i] = carry & 255;
        carry >>= 8;
      }
    }
  }
  return key.subarray(0, length);
}

export function encryptPkcs8(key: Uint8Array, name: string, password: Uint8Array): Uint8Array {
  const info = cipherInfo(name);
  if (!info) throw unknownCipher(name);
  if (info.mode === "gcm" || info.mode === "ccm") throw opensslError("0300007A", "evp", "cipher parameter error");
  const oid = CIPHERS[info.name];
  if (!oid) throw opensslError("0680006C", "asn1", "cipher has no object identifier");
  const salt = randomBytes(16);
  const rounds = 2048;
  const iv = info.ivLength ? randomBytes(info.ivLength) : null;
  const derived = derivePbkdf2(findDigest("sha256")!, password, salt, rounds, info.keyLength);
  const mac = sequence(encodeOid("1.2.840.113549.2.9"), NULL);
  return sequence(
    sequence(
      encodeOid(PBES2),
      sequence(
        sequence(encodeOid(PBKDF2), sequence(octets(salt), integer(rounds), mac)),
        sequence(encodeOid(oid), iv ? octets(iv) : NULL),
      ),
    ),
    octets(run(name, derived, iv, key, true)),
  );
}

function unknownCipher(name: string): Error {
  try {
    new RunningCipher(name, new Uint8Array(0), null, true, -1);
  } catch (error) {
    return error as Error;
  }
  return unsupported();
}

/* ------------------------------------------------------------------ */
/*  With the cipher in the headers                                     */
/* ------------------------------------------------------------------ */

/** As OpenSSL makes a key out of a password there: with MD5, and the start of the IV as salt. */
function deriveOld(password: Uint8Array, iv: Uint8Array, length: number): Uint8Array {
  const md5 = findDigest("md5")!;
  const key = new Uint8Array(length + 16);
  let hash = new Uint8Array(0);
  for (let at = 0; at < length; at += 16) {
    hash = Uint8Array.from(digestOf(md5, hash, password, iv.subarray(0, 8)));
    key.set(hash, at);
  }
  return key.subarray(0, length);
}

/** `header` is that of DEK-Info: the cipher, and the IV in hexadecimal. */
export function decryptPem(bytes: Uint8Array, header: string, password: Uint8Array): Uint8Array {
  const [name, hex = ""] = header.split(",");
  const info = cipherInfo(name.trim());
  if (!info?.ivLength) throw opensslError("04800072", "pem", "unsupported encryption");
  const iv = new Uint8Array((hex.trim().match(/../g) ?? []).map((pair) => parseInt(pair, 16)));
  return run(info.name, deriveOld(password, iv, info.keyLength), iv, bytes, false);
}

/** Gives the encrypted bytes, and the headers that tell how. */
export function encryptPem(
  bytes: Uint8Array,
  name: string,
  password: Uint8Array,
): { bytes: Uint8Array; headers: Record<string, string> } {
  const info = cipherInfo(name);
  if (!info) throw unknownCipher(name);
  if (!info.ivLength) throw opensslError("04800071", "pem", "unsupported cipher");
  const iv = randomBytes(info.ivLength);
  const encrypted = run(name, deriveOld(password, iv, info.keyLength), iv, bytes, true);
  const headers = {
    "Proc-Type": "4,ENCRYPTED",
    "DEK-Info": `${info.name.toUpperCase()},${bytesToHex(iv).toUpperCase()}`,
  };
  return { bytes: encrypted, headers };
}

/** For the parameters of a key, which name digests like certificates do. */
export const digestNamed = (item: Der): Digest => digestWithOid(item.items[0].oid) ?? findDigest("sha1")!;
