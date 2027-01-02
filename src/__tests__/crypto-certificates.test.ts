import * as native from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import crypto from "../polyfills/crypto";

const ours = crypto as unknown as typeof native;
// one for a server, and that of who signed it
const text = readFileSync(new URL("./fixtures/certificates.pem", import.meta.url), "utf8");
const [server, authority] = text.split(/(?<=-----END CERTIFICATE-----\r?\n)/);

/** The key of a certificate is made from this small number. */
function keyOf(number: number): JsonWebKey {
  const secret = Buffer.alloc(32);
  secret[31] = number;
  const pair = native.createECDH("prime256v1");
  pair.setPrivateKey(secret);
  const point = pair.getPublicKey();
  return {
    kty: "EC",
    crv: "P-256",
    d: secret.toString("base64url"),
    x: point.subarray(1, 33).toString("base64url"),
    y: point.subarray(33).toString("base64url"),
  };
}

describe("X509Certificate", () => {
  const both = [ours, native].map((module) => new module.X509Certificate(server));

  it("tells what Node tells about a certificate", () => {
    for (const pem of [server, authority]) {
      const [here, there] = [ours, native].map((module) => {
        const certificate = new module.X509Certificate(pem);
        // (newer versions of Node have more)
        const names = Object.getOwnPropertyNames(ours.X509Certificate.prototype) as (keyof native.X509Certificate)[];
        const values = names.filter((name) => typeof certificate[name] === "string" || typeof certificate[name] === "boolean");
        return {
          ...Object.fromEntries(values.map((name) => [name, certificate[name]])),
          keyUsage: certificate.keyUsage,
          raw: Buffer.from(certificate.raw).toString("hex"),
          key: certificate.publicKey.export({ format: "jwk" }),
          legacy: JSON.parse(JSON.stringify(certificate.toLegacyObject())),
          text: certificate.toString(),
          json: JSON.stringify(certificate),
        };
      });
      expect(here).toEqual(there);
      expect(here).toHaveProperty("fingerprint256");
    }
  });

  it("knows whom it is for, as OpenSSL does", () => {
    const hosts = [
      "example.org", "EXAMPLE.org", "www.example.org", "a.b.example.org", ".example.org", "foo.foo.org", "bar.foo.org",
      "evil.com", "server.example.org", "example.org.", "", "*.example.org",
    ];
    const options = [undefined, { wildcards: false }, { partialWildcards: false }, { subject: "always" }, { subject: "never" }];
    for (const host of hosts) {
      for (const option of options) {
        const [here, there] = both.map((certificate) => certificate.checkHost(host, option as never));
        expect(here, `${host} ${JSON.stringify(option)}`).toBe(there);
      }
    }
    for (const email of ["me@example.org", "ME@example.org", "me@EXAMPLE.org", "you@example.org"]) {
      const [here, there] = both.map((certificate) => certificate.checkEmail(email));
      expect(here, email).toBe(there);
    }
    for (const ip of ["127.0.0.1", "127.0.0.2", "2001:db8::1:0:0:1", "::1"]) {
      const [here, there] = both.map((certificate) => certificate.checkIP(ip));
      expect(here, ip).toBe(there);
    }
  });

  it("knows who signed it, and its key", () => {
    const [certificate, issuer] = [server, authority].map((pem) => new ours.X509Certificate(pem));
    expect(certificate.checkIssued(issuer)).toBe(true);
    expect(issuer.checkIssued(certificate)).toBe(false);
    expect(certificate.verify(issuer.publicKey)).toBe(true);
    expect(certificate.verify(certificate.publicKey)).toBe(false);
    const key = (number: number) => ours.createPrivateKey({ key: keyOf(number), format: "jwk" });
    expect(certificate.checkPrivateKey(key(9))).toBe(true);
    expect(certificate.checkPrivateKey(key(7))).toBe(false);
    expect(issuer.checkPrivateKey(key(7))).toBe(true);
  });

  it("refuses what isn't a certificate", () => {
    expect(() => new ours.X509Certificate("nothing")).toThrow("no start line");
    expect(() => new ours.X509Certificate(5 as never)).toThrow(TypeError);
    expect(ours.createPublicKey(server).equals(both[0].publicKey)).toBe(true);
  });
});
