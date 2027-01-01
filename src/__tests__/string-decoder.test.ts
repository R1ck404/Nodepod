import { describe, it, expect } from "vitest";
import { StringDecoder } from "../polyfills/string_decoder";

describe("StringDecoder", () => {
  it("preserves multibyte UTF-8 split across writes", () => {
    const dec = new StringDecoder("utf8");
    const part1 = dec.write(Uint8Array.of(0xe2, 0x82));
    const part2 = dec.write(Uint8Array.of(0xac));
    expect(part1 + part2).toBe("€");
    expect(part1 + part2).not.toContain("\uFFFD");
  });

  it("preserves emoji split across writes", () => {
    const dec = new StringDecoder("utf8");
    const a = dec.write(Uint8Array.of(0xf0, 0x9f));
    const b = dec.write(Uint8Array.of(0x98, 0x80));
    expect(a + b).toBe("😀");
  });

  it("decodes ASCII in one write", () => {
    const dec = new StringDecoder("utf8");
    expect(dec.write(Buffer.from("hello"))).toBe("hello");
  });

  for (const encoding of ["utf8", "utf16le", "latin1", "hex", "base64", "base64url"] as const) {
    it(`gives the same ${encoding} text in any pieces`, () => {
      const bytes = Buffer.from("\ufeffbé€😀z", encoding === "utf16le" ? "utf16le" : "utf8");
      for (const size of [1, 2, 3, 5]) {
        const dec = new StringDecoder(encoding);
        let text = "";
        for (let i = 0; i < bytes.length; i += size) text += dec.write(bytes.subarray(i, i + size));
        expect(text + dec.end()).toBe(bytes.toString(encoding));
      }
    });
  }

  it("gives what is left at the end, and can be used again", () => {
    const dec = new StringDecoder("utf8");
    expect([dec.write(Buffer.from([0xe2, 0x82])), dec.end(), dec.end(Buffer.from("x"))]).toEqual(["", "\ufffd", "x"]);
  });

  it("knows the other names of an encoding, and refuses what isn't one", () => {
    expect([new StringDecoder().encoding, new StringDecoder("UCS-2").encoding, new StringDecoder("binary").encoding])
      .toEqual(["utf8", "utf16le", "latin1"]);
    expect(() => new StringDecoder("nope" as never)).toThrow(expect.objectContaining({ code: "ERR_UNKNOWN_ENCODING" }));
    expect(() => new StringDecoder().write(5 as never)).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
  });
});
