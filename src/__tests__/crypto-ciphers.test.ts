import * as native from "node:crypto";
import { describe, expect, it } from "vitest";
import { Buffer } from "../polyfills/buffer";
import crypto from "../polyfills/crypto";

const KEY = native.createHash("sha512").update("key").digest();
const IV = native.createHash("sha512").update("iv").digest();
const MESSAGE = native.createHash("shake256", { outputLength: 100 }).update("message").digest();
const isOfNode = new Set(native.getCiphers());

const codeOf = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe("ciphers", () => {
  it("are described as in Node", () => {
    for (const name of crypto.getCiphers()) {
      // (Node 20 has fewer)
      if (!isOfNode.has(name) && name.includes("wrap-pad")) continue;
      expect(isOfNode.has(name), name).toBe(true);
      expect(crypto.getCipherInfo(name), name).toEqual(native.getCipherInfo(name));
    }
    expect(crypto.getCipherInfo("aes-128-nothing")).toBeUndefined();
    expect(crypto.getCipherInfo("aes-256-cbc", { ivLength: 12 })).toBeUndefined();
  });

  it("give what Node's give, and read it back", () => {
    const names = crypto.getCiphers();
    expect(names).toContain("aes-256-gcm");
    expect(names).toContain("chacha20-poly1305");
    for (const name of names) {
      const { mode, keyLength, ivLength = 0 } = native.getCipherInfo(name)!;
      const key = KEY.subarray(0, keyLength);
      const iv = ivLength ? IV.subarray(0, ivLength) : null;
      // (wrapping a key needs whole blocks)
      const message = mode === "wrap" ? MESSAGE.subarray(0, 64) : MESSAGE;
      const isAuthenticated = mode === "ccm" || mode === "gcm" || name === "chacha20-poly1305";
      const options = (isAuthenticated ? { authTagLength: 16 } : {}) as native.CipherGCMOptions;
      const associated = { plaintextLength: message.length };

      const run = (module: typeof native) => {
        const cipher = module.createCipheriv(name as "aes-128-gcm", key, iv!, options);
        if (isAuthenticated) cipher.setAAD(Buffer.from("more"), associated);
        // in pieces, except where that isn't possible
        const pieces =
          mode === "ccm" || mode === "wrap" ? [message] : [message.subarray(0, 5), message.subarray(5, 70), message.subarray(70)];
        const output = Buffer.concat([...pieces.map((piece) => cipher.update(piece)), cipher.final()]);
        return { output: output.toString("hex"), tag: isAuthenticated ? cipher.getAuthTag() : undefined };
      };
      let expected;
      try {
        expected = run(native);
      } catch {
        // (OpenSSL doesn't have the old ones everywhere)
        continue;
      }
      const ours = run(crypto as unknown as typeof native);
      expect(ours.output, name).toBe(expected.output);
      expect(ours.tag?.toString("hex"), name).toBe(expected.tag?.toString("hex"));

      const decipher = crypto.createDecipheriv(name, key, iv, options as Record<string, unknown>);
      if (isAuthenticated) decipher.setAuthTag(expected.tag!).setAAD("more", associated);
      const plain = Buffer.concat([decipher.update(expected.output, "hex"), decipher.final()]);
      expect(plain.toString("hex"), name).toBe(message.toString("hex"));
    }
  });

  it("refuse what was changed", () => {
    const [key, iv] = [KEY.subarray(0, 32), IV.subarray(0, 12)];
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const text = cipher.update("secret", "utf8", "hex") + cipher.final("hex");
    const tag = cipher.getAuthTag();
    tag[3] ^= 1;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv).setAuthTag(tag);
    decipher.update(text, "hex");
    expect(() => decipher.final()).toThrow("Unsupported state or unable to authenticate data");

    const broken = crypto.createDecipheriv("aes-256-cbc", key, IV.subarray(0, 16));
    broken.update(Buffer.alloc(32));
    expect(codeOf(() => broken.final())).toBe("ERR_OSSL_BAD_DECRYPT");
  });

  it("refuse what Node refuses", () => {
    const key = Buffer.alloc(16);
    expect(codeOf(() => crypto.createCipheriv("aes-128-nothing", key, null))).toBe("ERR_CRYPTO_UNKNOWN_CIPHER");
    expect(codeOf(() => crypto.createCipheriv("aes-128-cbc", Buffer.alloc(15), key))).toBe("ERR_CRYPTO_INVALID_KEYLEN");
    expect(codeOf(() => crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(3)))).toBe("ERR_CRYPTO_INVALID_IV");
    expect(codeOf(() => crypto.createCipheriv("aes-128-cbc", 1 as never, key))).toBe("ERR_INVALID_ARG_TYPE");
    const cipher = crypto.createCipheriv("aes-128-cbc", key, key);
    cipher.final();
    expect(codeOf(() => cipher.final())).toBe("ERR_CRYPTO_INVALID_STATE");
    const unpadded = crypto.createCipheriv("aes-128-cbc", key, key).setAutoPadding(false);
    unpadded.update("short");
    expect(codeOf(() => unpadded.final())).toBe("ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH");
  });

  it("are streams that can be read from after end()", async () => {
    const [key, iv] = [KEY.subarray(0, 16), IV.subarray(0, 16)];
    const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
    cipher.end("some text");
    const encrypted = cipher.read() as Buffer;
    const expected = native.createCipheriv("aes-128-cbc", key, iv);
    expect(encrypted.toString("hex")).toBe(expected.update("some text", "utf8", "hex") + expected.final("hex"));

    const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
    const pieces: Buffer[] = [];
    const ended = new Promise((resolve) => decipher.on("data", (piece: Buffer) => pieces.push(piece)).on("end", resolve));
    decipher.write(encrypted.subarray(0, 3));
    decipher.end(encrypted.subarray(3));
    await ended;
    expect(Buffer.concat(pieces).toString()).toBe("some text");

    const failing = crypto.createDecipheriv("aes-128-cbc", key, iv);
    const failed = new Promise<Error>((resolve) => failing.on("error", resolve));
    failing.end("not encrypted");
    expect((await failed).message).toContain("wrong final block length");
  });
});

describe("hashes as streams", () => {
  it("keep their state for when it's needed, and can be read from after end()", () => {
    const hash = crypto.createHash("sha1");
    expect(Object.keys(hash)).not.toContain("_readableState");
    hash.setEncoding("hex");
    hash.write("a");
    hash.end("bc");
    expect(hash.read()).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
  });

  it("don't show what they have inside when they are printed", () => {
    const handle = Object.getOwnPropertySymbols(crypto.createHmac("sha1", "secret"))[0];
    const hmac = crypto.createHmac("sha1", "secret") as unknown as Record<symbol, object>;
    expect(Object.keys(hmac[handle])).toEqual([]);
    expect(hmac[handle].constructor.name).toBe("Hmac");
  });

  it("go on from a copy, and give as many bytes as SHAKE is asked for", () => {
    const hash = crypto.createHash("sha256").update("a");
    const copy = hash.copy().update("b");
    expect(hash.update("bc").digest("hex")).toBe(native.createHash("sha256").update("abc").digest("hex"));
    expect(copy.digest("hex")).toBe(native.createHash("sha256").update("ab").digest("hex"));
    expect(() => hash.copy()).toThrow("Digest already called");
    expect(crypto.createHash("shake128", { outputLength: 40 }).update("x").digest("hex")).toBe(
      native.createHash("shake128", { outputLength: 40 }).update("x").digest("hex"),
    );
  });

  it("know every digest that they say they know", () => {
    const names = new Set(native.getHashes());
    for (const name of crypto.getHashes()) {
      expect(names.has(name), name).toBe(true);
      let expected;
      try {
        expected = native.createHash(name).update("text").digest("hex");
      } catch {
        continue;
      }
      expect(crypto.createHash(name).update("text").digest("hex"), name).toBe(expected);
      expect(crypto.hash(name, "text"), name).toBe(expected);
    }
  });
});
