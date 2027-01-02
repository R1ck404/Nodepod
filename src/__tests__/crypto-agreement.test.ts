import * as native from "node:crypto";
import { describe, expect, it } from "vitest";
import crypto from "../polyfills/crypto";

const ours = crypto as unknown as typeof native;
type Pair = { publicKey: native.KeyObject; privateKey: native.KeyObject };

describe("Diffie-Hellman", () => {
  it("agrees with Node, for the known groups and for others", () => {
    for (const name of ["modp5", "modp14"]) {
      const [here, there] = [ours.getDiffieHellman(name), native.getDiffieHellman(name)];
      expect(here.getPrime("hex")).toBe(there.getPrime("hex"));
      here.generateKeys();
      there.generateKeys();
      expect(here.computeSecret(there.getPublicKey()).toString("hex")).toBe(
        there.computeSecret(here.getPublicKey()).toString("hex"),
      );
    }
    const here = ours.createDiffieHellman(512);
    const there = native.createDiffieHellman(here.getPrime(), here.getGenerator());
    expect(here.verifyError).toBe(there.verifyError);
    const key = there.generateKeys();
    here.generateKeys();
    expect(here.computeSecret(key, null as never, "hex")).toBe(
      there.computeSecret(here.getPublicKey("hex"), "hex", "hex"),
    );
  });

  it("fails as in Node", () => {
    const pair = ours.getDiffieHellman("modp5");
    expect(() => pair.getPublicKey()).toThrow("No public key - did you forget to generate one?");
    expect(() => pair.computeSecret(Buffer.from([1]))).toThrow("Supplied key is too small");
    expect(() => ours.getDiffieHellman("modp99")).toThrow("Unknown DH group");
  });
});

describe("ECDH", () => {
  it("agrees with Node on every curve that is there", () => {
    const curves = ours.getCurves();
    expect(curves).toEqual(expect.arrayContaining(["prime256v1", "secp256k1", "secp384r1", "secp521r1"]));
    for (const curve of curves) {
      const [here, there] = [ours.createECDH(curve), native.createECDH(curve)];
      here.generateKeys();
      there.generateKeys();
      const secret = there.computeSecret(here.getPublicKey()).toString("hex");
      expect(here.computeSecret(there.getPublicKey("hex", "compressed"), "hex", "hex"), curve).toBe(secret);
      there.setPrivateKey(here.getPrivateKey());
      expect(here.getPublicKey("hex", "hybrid"), curve).toBe(there.getPublicKey("hex", "hybrid"));
      const short = here.getPublicKey("hex", "compressed");
      expect(ours.ECDH.convertKey(short, curve, "hex", "hex", "uncompressed"), curve).toBe(here.getPublicKey("hex"));
    }
  });

  it("fails as in Node", () => {
    const pair = ours.createECDH("prime256v1");
    expect(() => pair.getPublicKey()).toThrow("Failed to get ECDH public key");
    pair.generateKeys();
    expect(() => pair.computeSecret(Buffer.alloc(65, 1))).toThrow("Public key is not valid for specified curve");
    expect(() => pair.setPrivateKey(Buffer.alloc(32))).toThrow("Private key is not valid for specified curve.");
    expect(() => ours.createECDH("nothing")).toThrow("Invalid EC curve name");
  });
});

describe("diffieHellman()", () => {
  it("agrees with Node for each kind of key", () => {
    const kinds: [string, object][] = [["x25519", {}], ["x448", {}], ["ec", { namedCurve: "P-384" }], ["dh", { group: "modp5" }]];
    for (const [type, options] of kinds) {
      const make = (module: typeof native) =>
        (module.generateKeyPairSync as unknown as (type: string, options: object) => Pair)(type, options);
      const [here, there] = [make(ours), make(native)];
      const spki = { type: "spki", format: "pem" } as const;
      const secret = ours.diffieHellman({
        privateKey: here.privateKey,
        publicKey: ours.createPublicKey(there.publicKey.export(spki)),
      });
      const expected = native.diffieHellman({
        privateKey: there.privateKey,
        publicKey: native.createPublicKey(here.publicKey.export(spki)),
      });
      expect(secret.toString("hex"), type).toBe(expected.toString("hex"));
    }
  });
});

describe("keys from a password", () => {
  it("are those of Node", async () => {
    expect(ours.pbkdf2Sync("p", "s", 3, 50, "sha512").toString("hex")).toBe(
      native.pbkdf2Sync("p", "s", 3, 50, "sha512").toString("hex"),
    );
    const hkdf = Buffer.from(ours.hkdfSync("sha256", "k", "s", "i", 50)).toString("hex");
    expect(hkdf).toBe(Buffer.from(native.hkdfSync("sha256", "k", "s", "i", 50)).toString("hex"));
    const options = { N: 64, r: 2, p: 3 };
    const expected = native.scryptSync("p", "s", 40, options).toString("hex");
    expect(ours.scryptSync("p", "s", 40, options).toString("hex")).toBe(expected);
    const later = await new Promise<Buffer>((resolve, reject) =>
      ours.scrypt("p", "s", 40, options, (error, key) => (error ? reject(error) : resolve(key))),
    );
    expect(later.toString("hex")).toBe(expected);
  });

  it("need arguments that are right", () => {
    expect(() => ours.pbkdf2Sync("p", "s", 1, 5, "nothing")).toThrow("Invalid digest: nothing");
    expect(() => ours.pbkdf2Sync("p", "s", 0, 5, "sha1")).toThrow(RangeError);
    expect(() => ours.scryptSync("p", "s", 5, { N: 3 })).toThrow("Invalid scrypt params");
    expect(() => ours.hkdfSync("sha256", "k", "s", "i", 255 * 32 + 1)).toThrow("Invalid key length");
  });
});

describe("random numbers", () => {
  it("stay between their limits", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 300; i++) seen.add(ours.randomInt(5, 8));
    expect([...seen].sort()).toEqual([5, 6, 7]);
    expect(() => ours.randomInt(5, 5)).toThrow(RangeError);
  });

  it("that are primes can be safe, or fit a rest", () => {
    for (const bits of [24, 40, 100]) {
      const safe = ours.generatePrimeSync(bits, { safe: true, bigint: true });
      expect(native.checkPrimeSync(safe) && native.checkPrimeSync((safe - 1n) / 2n)).toBe(true);
      expect(safe.toString(2).length).toBe(bits);
      const rest = ours.generatePrimeSync(bits, { add: 30n, rem: 11n, bigint: true });
      expect(native.checkPrimeSync(rest) && rest % 30n).toBe(11n);
    }
    expect(ours.checkPrimeSync(561n)).toBe(false);
    expect(ours.checkPrimeSync(2n ** 127n - 1n)).toBe(true);
  });
});
