import * as native from "node:crypto";
import { describe, expect, it } from "vitest";
import crypto from "../polyfills/crypto";

const ours = crypto as unknown as typeof native;
const MESSAGE = Buffer.from("a message");
// what Node has for a kind of key, and how it signs
const KINDS: [type: string, options: object, canSign: boolean][] = [
  ["rsa", { modulusLength: 1024 }, true],
  ["rsa-pss", { modulusLength: 1024, hashAlgorithm: "sha256", mgf1HashAlgorithm: "sha256", saltLength: 20 }, true],
  ["dsa", { modulusLength: 1024, divisorLength: 160 }, true],
  ["ec", { namedCurve: "prime256v1" }, true],
  ["ec", { namedCurve: "secp384r1" }, true],
  ["ec", { namedCurve: "secp521r1" }, true],
  ["ec", { namedCurve: "secp256k1" }, true],
  ["ed25519", {}, true],
  ["ed448", {}, true],
  ["x25519", {}, false],
  ["x448", {}, false],
  ["dh", { group: "modp14" }, false],
];

type Pair = { publicKey: native.KeyObject; privateKey: native.KeyObject };
const generate = (module: typeof native, type: string, options: object): Pair =>
  (module.generateKeyPairSync as unknown as (type: string, options: object) => Pair)(type, options);

describe("keys", () => {
  for (const [type, options, canSign] of KINDS) {
    it(`of ${type} ${JSON.stringify(options)} go from here to Node and back`, () => {
      for (const [from, to] of [[ours, native], [native, ours]]) {
        const { publicKey, privateKey } = generate(from, type, options);
        const spki = { type: "spki", format: "der" } as const;
        const pkcs8 = { type: "pkcs8", format: "der" } as const;
        const publicThere = to.createPublicKey({ key: publicKey.export(spki), ...spki });
        const privateThere = to.createPrivateKey({ key: privateKey.export(pkcs8), ...pkcs8 });
        expect(privateThere.asymmetricKeyType).toBe(type);
        expect(publicThere.asymmetricKeyDetails).toEqual(publicKey.asymmetricKeyDetails);
        expect(privateThere.export(pkcs8).equals(privateKey.export(pkcs8))).toBe(true);
        expect(to.createPublicKey(privateThere).export(spki).equals(publicKey.export(spki))).toBe(true);
        expect(publicThere.export({ type: "spki", format: "pem" })).toBe(publicKey.export({ type: "spki", format: "pem" }));
        if (!canSign) continue;
        const digest = type.startsWith("ed") ? null : "sha256";
        const signature = from.sign(digest, MESSAGE, privateKey);
        expect(to.verify(digest, MESSAGE, publicThere, signature)).toBe(true);
        expect(to.verify(digest, Buffer.from("another"), publicThere, signature)).toBe(false);
      }
    });
  }

  it("go through JSON Web Keys, and the older forms in PEM", () => {
    for (const [type, options] of KINDS) {
      if (type === "dsa" || type === "dh" || type === "rsa-pss") continue;
      const { publicKey, privateKey } = generate(ours, type, options);
      const jwk = privateKey.export({ format: "jwk" });
      const there = native.createPrivateKey({ key: jwk, format: "jwk" });
      expect(there.export({ format: "jwk" })).toEqual(jwk);
      expect(ours.createPrivateKey({ key: jwk, format: "jwk" }).equals(privateKey)).toBe(true);
      const publicJwk = publicKey.export({ format: "jwk" });
      expect(native.createPublicKey({ key: publicJwk, format: "jwk" }).export({ format: "jwk" })).toEqual(publicJwk);

      const old = type === "rsa" ? "pkcs1" : type === "ec" ? "sec1" : undefined;
      if (!old) continue;
      const pem = privateKey.export({ type: old, format: "pem" }) as string;
      expect(pem).toBe(there.export({ type: old, format: "pem" }));
      expect(ours.createPrivateKey(pem).equals(privateKey)).toBe(true);
    }
  });

  it("are encrypted with a passphrase", () => {
    const { privateKey } = ours.generateKeyPairSync("ec", { namedCurve: "P-256" });
    for (const type of ["pkcs8", "sec1"] as const) {
      const settings = { type, format: "pem", cipher: "aes-256-cbc", passphrase: "open" } as const;
      const pem = privateKey.export(settings) as string;
      expect(pem).toContain("ENCRYPTED");
      const there = native.createPrivateKey({ key: pem, passphrase: "open" });
      expect(there.export({ format: "jwk" })).toEqual(privateKey.export({ format: "jwk" }));
      const back = there.export(settings) as string;
      expect(ours.createPrivateKey({ key: back, passphrase: "open" }).equals(privateKey)).toBe(true);
      expect(() => ours.createPrivateKey({ key: back, passphrase: "wrong" })).toThrow(/bad decrypt|unsupported|asn1/);
      expect(() => ours.createPrivateKey(back)).toThrow("interrupted or cancelled");
    }
  });

  it("are made in the background too, already written if that's asked", async () => {
    const pair = await new Promise<{ publicKey: string; privateKey: string }>((resolve, reject) =>
      ours.generateKeyPair(
        "rsa",
        {
          modulusLength: 2048,
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        },
        (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey })),
      ),
    );
    const signature = ours.createSign("sha256").update(MESSAGE).sign(pair.privateKey, "base64");
    expect(native.createVerify("sha256").update(MESSAGE).verify(pair.publicKey, signature, "base64")).toBe(true);
    const secret = ours.generateKeySync("aes", { length: 256 });
    expect(secret.symmetricKeySize).toBe(32);
  });

  it("are the same to WebCrypto", async () => {
    const pair = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await globalThis.crypto.subtle.exportKey("jwk", pair.privateKey);
    const key = ours.createPrivateKey({ key: jwk as JsonWebKey, format: "jwk" });
    const signature = ours.sign("sha256", MESSAGE, { key, dsaEncoding: "ieee-p1363" });
    const algorithm = { name: "ECDSA", hash: "SHA-256" };
    expect(await globalThis.crypto.subtle.verify(algorithm, pair.publicKey, signature as BufferSource, MESSAGE)).toBe(true);
  });

  it("refuse what Node refuses, with its errors", () => {
    const { publicKey, privateKey } = ours.generateKeyPairSync("rsa", { modulusLength: 1024 });
    const both = (run: (module: typeof native, keys: Pair) => unknown) => {
      const there = {
        publicKey: native.createPublicKey(publicKey.export({ type: "spki", format: "pem" })),
        privateKey: native.createPrivateKey(privateKey.export({ type: "pkcs8", format: "pem" })),
      };
      return ([[ours, { publicKey, privateKey }], [native, there]] as const).map(([module, keys]) => {
        try {
          return run(module, keys);
        } catch (error) {
          const { name, code, message } = error as Error & { code?: string };
          return { name, code, message };
        }
      });
    };
    const calls: ((module: typeof native, keys: Pair) => unknown)[] = [
      (module) => module.createPrivateKey("nothing"),
      (module) => module.createPublicKey(5 as never),
      (module) => module.createSecretKey(undefined as never),
      (module) => module.createPrivateKey({ key: Buffer.from("junk"), format: "der", type: "pkcs8" }),
      (module) => module.createPublicKey({ key: { kty: "RSA" }, format: "jwk" }),
      (module) => module.createPublicKey({ key: { kty: "EC", crv: "P-1" }, format: "jwk" }),
      (module, keys) => module.createPublicKey(keys.publicKey as never),
      (module, keys) => module.sign("sha256", MESSAGE, keys.publicKey),
      (module, keys) => keys.privateKey.export({ type: "sec1", format: "pem" }),
      (module, keys) => keys.privateKey.export({ type: "pkcs8", format: "pem", cipher: "nothing", passphrase: "x" }),
      (module) => module.generateKeyPairSync("rsa", {} as never),
      (module) => module.generateKeyPairSync("ec", { namedCurve: "nothing" }),
      (module) => module.generateKeyPairSync("nothing" as never, {} as never),
      (module) => module.generateKeySync("aes", { length: 5 }),
    ];
    for (const call of calls) {
      const [here, there] = both(call);
      expect(here, call.toString()).toEqual(there);
      expect(here, call.toString()).toHaveProperty("message");
    }
  });
});

describe("RSA encryption", () => {
  const { publicKey, privateKey } = ours.generateKeyPairSync("rsa", { modulusLength: 1024 });
  const [publicPem, privatePem] = [
    publicKey.export({ type: "spki", format: "pem" }) as string,
    privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  ];

  it("is read by Node, and the other way round", () => {
    const { RSA_PKCS1_PADDING, RSA_PKCS1_OAEP_PADDING } = native.constants;
    const settings = [{}, { padding: RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256", oaepLabel: Buffer.from("l") }];
    for (const options of settings) {
      const there = native.publicEncrypt({ key: publicPem, ...options }, MESSAGE);
      expect(ours.privateDecrypt({ key: privatePem, ...options }, there).toString()).toBe("a message");
      const here = ours.publicEncrypt({ key: publicPem, ...options }, MESSAGE);
      expect(native.privateDecrypt({ key: privatePem, ...options }, here).toString()).toBe("a message");
    }
    const padded = { key: publicPem, padding: RSA_PKCS1_PADDING };
    const text = native.publicEncrypt(padded, MESSAGE);
    expect(ours.privateDecrypt({ key: privatePem, padding: RSA_PKCS1_PADDING }, text).toString()).toBe("a message");
    expect(native.publicDecrypt(publicPem, ours.privateEncrypt(privatePem, MESSAGE)).toString()).toBe("a message");
    expect(ours.publicDecrypt(publicPem, native.privateEncrypt(privatePem, MESSAGE)).toString()).toBe("a message");
  });

  it("fails when it's too long or not for this key", () => {
    expect(() => ours.publicEncrypt(publicPem, Buffer.alloc(200))).toThrow("data too large for key size");
    expect(() => ours.privateDecrypt(privatePem, Buffer.alloc(128, 1))).toThrow("oaep decoding error");
  });
});

describe("signatures", () => {
  it("of RSA-PSS and ECDSA have the options of Node", () => {
    const { RSA_PKCS1_PSS_PADDING: padding, RSA_PSS_SALTLEN_DIGEST, RSA_PSS_SALTLEN_MAX_SIGN } = native.constants;
    const rsa = generate(ours, "rsa", { modulusLength: 1024 });
    const pem = rsa.publicKey.export({ type: "spki", format: "pem" }) as string;
    for (const saltLength of [RSA_PSS_SALTLEN_DIGEST, RSA_PSS_SALTLEN_MAX_SIGN, 7]) {
      const signature = ours.sign("sha256", MESSAGE, { key: rsa.privateKey, padding, saltLength });
      expect(native.verify("sha256", MESSAGE, { key: pem, padding, saltLength }, signature)).toBe(true);
      expect(ours.verify("sha256", MESSAGE, { key: pem, padding, saltLength: 9 }, signature)).toBe(false);
    }
    const ec = generate(ours, "ec", { namedCurve: "P-256" });
    const ecPem = ec.publicKey.export({ type: "spki", format: "pem" }) as string;
    const signature = ours.sign("sha256", MESSAGE, { key: ec.privateKey, dsaEncoding: "ieee-p1363" });
    expect(signature.length).toBe(64);
    expect(native.verify("sha256", MESSAGE, { key: ecPem, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
    expect(ours.verify("sha256", MESSAGE, ec.publicKey, signature)).toBe(false);
  });

  it("are given in pieces, and call back", async () => {
    const { publicKey, privateKey } = generate(ours, "ec", { namedCurve: "P-256" });
    const sign = ours.createSign("sha256");
    sign.write("a mes");
    sign.end("sage");
    const signature = sign.sign(privateKey);
    expect(ours.createVerify("sha256").update("a message").verify(publicKey, signature)).toBe(true);
    const later = await new Promise((resolve, reject) =>
      ours.verify("sha256", MESSAGE, publicKey, signature, (error, result) => (error ? reject(error) : resolve(result))),
    );
    expect(later).toBe(true);
    expect(() => ours.createSign("nothing")).toThrow("Invalid digest");
    expect(() => sign.sign(undefined as never)).toThrow("No key provided to sign");
  });
});
