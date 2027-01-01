import { Buffer as NodeBuffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import bufferModule, { Buffer, SlowBuffer, transcode } from "../polyfills/buffer";
import { inspect } from "../polyfills/util";

// (also passes against Node's own module)
const Old = Buffer as any;
const hex = (buffer: unknown): string => (buffer as Buffer).toString("hex");
const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error: any) {
    return `${error.code}: ${error.message}`;
  }
  return "nothing thrown";
};

describe("making a Buffer", () => {
  it("works the old ways, with and without new", () => {
    expect(hex(new Old("abc"))).toBe("616263");
    expect(hex(Old("616263", "hex"))).toBe("616263");
    expect(hex(new Old(3))).toBe("000000");
    expect(hex(new Old([1, 2, 300]))).toBe("01022c");
    expect(new Old.alloc(2)).toHaveLength(2);
    expect(Old(2)).toBeInstanceOf(Buffer);
    expect(Buffer.alloc(0).constructor).toBe(Buffer);
    expect(codeOf(() => new Old(3, "hex"))).toBe('ERR_INVALID_ARG_TYPE: The "string" argument must be of type string. Received type number (3)');
  });

  it("takes what holds a text or a list", () => {
    expect(Buffer.from(new String("abc") as never).toString()).toBe("abc");
    expect(Buffer.from({ [Symbol.toPrimitive]: () => "abc" } as never).toString()).toBe("abc");
    expect(hex(Buffer.from({ length: 2, 0: 1, 1: 2 }))).toBe("0102");
    expect(hex(Buffer.from({ length: "2" } as never))).toBe("");
    expect(hex(Buffer.from(JSON.parse(JSON.stringify(Buffer.from("abc")))))).toBe("616263");
    expect(hex(Buffer.from(new Uint16Array([1, 0x1ff])))).toBe("01ff");
    expect(hex(Buffer.copyBytesFrom(new Uint16Array([1, 0x1ff]), 1))).toBe("ff01");
  });

  it("says what it can't take", () => {
    const expected = "of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object";
    for (const [value, received] of [
      [undefined, "undefined"],
      [null, "null"],
      [5, "type number (5)"],
      [{}, "an instance of Object"],
      [() => {}, "function "],
    ] as [never, string][]) {
      expect(codeOf(() => Buffer.from(value))).toBe(
        `ERR_INVALID_ARG_TYPE: The first argument must be ${expected}. Received ${received}`,
      );
    }
    expect(codeOf(() => Buffer.from("abc", "nope" as never))).toBe("ERR_UNKNOWN_ENCODING: Unknown encoding: nope");
    expect(codeOf(() => Buffer.alloc(-1))).toMatch(/^ERR_OUT_OF_RANGE: The value of "size" is out of range\. It must be >= 0 && <= \d+\. Received -1$/);
    expect(codeOf(() => Buffer.alloc("5" as never))).toBe(`ERR_INVALID_ARG_TYPE: The "size" argument must be of type number. Received type string ('5')`);
    expect(codeOf(() => Buffer.from(new ArrayBuffer(2), 3))).toBe('ERR_BUFFER_OUT_OF_BOUNDS: "offset" is outside of buffer bounds');
    expect(codeOf(() => Buffer.from(new ArrayBuffer(2), 1, 2))).toBe('ERR_BUFFER_OUT_OF_BOUNDS: "length" is outside of buffer bounds');
  });

  it("joins buffers, up to a length", () => {
    const parts = [Buffer.from("ab"), new Uint8Array([0x63, 0x64])];
    expect(Buffer.concat(parts).toString()).toBe("abcd");
    expect(Buffer.concat(parts, 3).toString()).toBe("abc");
    expect(hex(Buffer.concat(parts, 6))).toBe("616263640000");
    expect(codeOf(() => Buffer.concat(["ab"] as never))).toBe(
      `ERR_INVALID_ARG_TYPE: The "list[0]" argument must be an instance of Buffer or Uint8Array. Received type string ('ab')`,
    );
  });

  it("has a SlowBuffer", () => {
    expect((SlowBuffer as any)(2)).toBeInstanceOf(Buffer);
    expect(new (SlowBuffer as any)(2)).toHaveLength(2);
  });
});

describe("the numbers of a Buffer", () => {
  it("come back as they were written", () => {
    const buffer = Buffer.alloc(8) as any;
    for (const [kind, size, values] of [
      ["Int8", 1, [-128, 127]],
      ["UInt8", 1, [0, 255]],
      ["Int16LE", 2, [-32768, 32767]],
      ["Int16BE", 2, [-32768, 258]],
      ["UInt16LE", 2, [65535, 258]],
      ["UInt16BE", 2, [65535, 258]],
      ["Int32LE", 4, [-(2 ** 31), 2 ** 31 - 1]],
      ["Int32BE", 4, [-(2 ** 31), 16909060]],
      ["UInt32LE", 4, [2 ** 32 - 1, 16909060]],
      ["UInt32BE", 4, [2 ** 32 - 1, 16909060]],
      ["FloatLE", 4, [1.5, -Infinity]],
      ["FloatBE", 4, [1.5, -0]],
      ["DoubleLE", 8, [Math.PI, Number.MIN_VALUE]],
      ["DoubleBE", 8, [Math.PI, Number.MAX_VALUE]],
      ["BigInt64LE", 8, [-(2n ** 63n), 5n]],
      ["BigInt64BE", 8, [2n ** 63n - 1n, -5n]],
      ["BigUInt64LE", 8, [2n ** 64n - 1n, 5n]],
      ["BigUInt64BE", 8, [2n ** 64n - 1n, 5n]],
    ] as [string, number, (number | bigint)[]][]) {
      for (const value of values) {
        expect(buffer[`write${kind}`](value)).toBe(size);
        expect(buffer[`read${kind}`]()).toBe(value);
        expect(buffer[`read${kind}`](0)).toBe(value);
      }
    }
    for (let width = 1; width <= 6; width++) {
      const most = 2 ** (8 * width) - 1;
      for (const end of ["LE", "BE"]) {
        expect(buffer[`writeUInt${end}`](most - 5, 1, width)).toBe(1 + width);
        expect(buffer[`readUInt${end}`](1, width)).toBe(most - 5);
        expect(buffer[`writeInt${end}`](-5, 1, width)).toBe(1 + width);
        expect(buffer[`readInt${end}`](1, width)).toBe(-5);
      }
    }
  });

  it("can be read by their other names", () => {
    const buffer = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) as any;
    expect(buffer.readUint32BE(1)).toBe(0x02030405);
    expect(buffer.readUintLE(0, 3)).toBe(0x030201);
    expect(buffer.readBigUint64BE()).toBe(0x0102030405060708n);
  });

  it("aren't read or written outside it", () => {
    const buffer = Buffer.alloc(4) as any;
    expect(codeOf(() => buffer.readUInt32LE(1))).toBe('ERR_OUT_OF_RANGE: The value of "offset" is out of range. It must be >= 0 and <= 0. Received 1');
    expect(codeOf(() => buffer.readUInt8(1.5))).toBe('ERR_OUT_OF_RANGE: The value of "offset" is out of range. It must be an integer. Received 1.5');
    expect(codeOf(() => buffer.readUInt8("1"))).toBe(`ERR_INVALID_ARG_TYPE: The "offset" argument must be of type number. Received type string ('1')`);
    expect(codeOf(() => buffer.readDoubleLE())).toBe("ERR_BUFFER_OUT_OF_BOUNDS: Attempt to access memory outside buffer bounds");
    expect(codeOf(() => buffer.writeUInt8(256))).toBe('ERR_OUT_OF_RANGE: The value of "value" is out of range. It must be >= 0 and <= 255. Received 256');
    expect(codeOf(() => buffer.writeInt32LE(2 ** 31))).toBe(
      'ERR_OUT_OF_RANGE: The value of "value" is out of range. It must be >= -2147483648 and <= 2147483647. Received 2147483648',
    );
    expect(codeOf(() => buffer.readUIntLE(0, 7))).toBe('ERR_OUT_OF_RANGE: The value of "byteLength" is out of range. It must be >= 1 and <= 6. Received 7');
  });

  it("swap their bytes", () => {
    expect(hex(Buffer.from("0102030405060708", "hex").swap16())).toBe("0201040306050807");
    expect(hex(Buffer.from("0102030405060708", "hex").swap32())).toBe("0403020108070605");
    expect(hex(Buffer.from("0102030405060708", "hex").swap64())).toBe("0807060504030201");
    expect(codeOf(() => Buffer.alloc(3).swap16())).toBe("ERR_INVALID_BUFFER_SIZE: Buffer size must be a multiple of 16-bits");
  });
});

describe("the text of a Buffer", () => {
  it("is what Node makes of it in every encoding", () => {
    const texts = ["", "a", "abc", "héé", "€", "a😀b", "\ufeffx", "\ud800", "x\udc00y", "4142", "414g42", "QUI=", "QUJD\nRA==", "_-_-", "+/+/", "A=B", "é0a"];
    const encodings = ["utf8", "UTF-8", "utf16le", "ucs-2", "latin1", "binary", "ascii", "hex", "base64", "base64url"] as BufferEncoding[];
    for (const text of texts) {
      for (const encoding of encodings) {
        const [ours, theirs] = [Buffer.from(text, encoding), NodeBuffer.from(text, encoding)];
        expect([text, encoding, hex(ours)]).toEqual([text, encoding, theirs.toString("hex")]);
        expect(ours.toString(encoding)).toBe(theirs.toString(encoding));
        expect(Buffer.byteLength(text, encoding)).toBe(NodeBuffer.byteLength(text, encoding));
        for (const room of [1, 3, 5]) {
          const [to, wanted] = [Buffer.alloc(6, 0x2e), NodeBuffer.alloc(6, 0x2e)];
          expect(to.write(text, 1, room, encoding)).toBe(wanted.write(text, 1, room, encoding));
          expect(hex(to)).toBe(wanted.toString("hex"));
        }
      }
    }
    const bytes = [0xff, 0x41, 0xc3, 0xa9, 0xe2, 0x82, 0xed, 0xa0, 0x80, 0xf0, 0x9f, 0x98, 0x80, 0xef, 0xbb, 0xbf, 0xc3];
    for (const encoding of encodings) {
      for (const [start, end] of [[0, 17], [1, 9], [2, 6], [5, 3], [13, 99], [-3, 2]]) {
        expect(Buffer.from(bytes).toString(encoding, start, end)).toBe(NodeBuffer.from(bytes).toString(encoding, start, end));
      }
    }
  });

  it("is never cut in half", () => {
    const buffer = Buffer.alloc(4);
    expect(buffer.write("a€€")).toBe(4);
    expect(buffer.write("€€")).toBe(3);
    expect(Buffer.alloc(3).write("ab", "utf16le")).toBe(2);
  });

  it("is found", () => {
    const buffer = Buffer.from("this is a buffer");
    expect(buffer.indexOf("is")).toBe(2);
    expect(buffer.indexOf("is", 3)).toBe(5);
    expect(buffer.indexOf("is", -12)).toBe(5);
    expect(buffer.lastIndexOf("is")).toBe(5);
    expect(buffer.lastIndexOf("is", 4)).toBe(2);
    expect(buffer.indexOf("")).toBe(0);
    expect(buffer.indexOf("", 99)).toBe(16);
    expect(buffer.lastIndexOf("", 99)).toBe(16);
    expect(buffer.indexOf(0x62 + 256)).toBe(10);
    expect(buffer.indexOf(Buffer.from("a buffer"))).toBe(8);
    expect(buffer.includes("YSBi", 0, "base64")).toBe(true);
    // (not halfway a character)
    expect(Buffer.from("\u6161\u0062", "utf16le").indexOf("\u6261", 0, "utf16le")).toBe(-1);
    expect(codeOf(() => buffer.indexOf({} as never))).toBe(
      'ERR_INVALID_ARG_TYPE: The "value" argument must be one of type number or string or an instance of Buffer or Uint8Array. Received an instance of Object',
    );
  });

  it("fills it", () => {
    expect(Buffer.alloc(7, "abc").toString()).toBe("abcabca");
    expect(Buffer.alloc(5).fill("YWI=", "base64").toString()).toBe("ababa");
    expect(Buffer.alloc(5, ".").fill("é", 1, 4).toString("latin1")).toBe(".Ã©Ã.");
    expect(hex(Buffer.alloc(3).fill(0x1ff))).toBe("ffffff");
    expect(codeOf(() => Buffer.alloc(3).fill("zz", "hex"))).toBe("ERR_INVALID_ARG_VALUE: The argument 'value' is invalid. Received 'zz'");
  });

  it("changes to another encoding", () => {
    expect(hex(transcode(Buffer.from("é€"), "utf8", "latin1"))).toBe("e93f");
    expect(hex(transcode(Buffer.from("é€"), "utf8", "utf16le"))).toBe("e900ac20");
    expect(codeOf(() => transcode(Buffer.from("a"), "utf8", "hex"))).toBe("U_ILLEGAL_ARGUMENT_ERROR: Unable to transcode Buffer [U_ILLEGAL_ARGUMENT_ERROR]");
  });
});

describe("parts of a Buffer", () => {
  it("are compared and copied", () => {
    const [a, b] = [Buffer.from("xxabc"), Buffer.from("abcyy")];
    expect(a.compare(b, 0, 3, 2)).toBe(0);
    expect(a.compare(b, 0, 2, 2)).toBe(1);
    expect(Buffer.compare(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(-1);
    expect(b.copy(a, 1, 2)).toBe(3);
    expect(a.toString()).toBe("xcyyc");
    expect(codeOf(() => a.copy(b, 0, 9))).toBe('ERR_OUT_OF_RANGE: The value of "sourceStart" is out of range. It must be >= 0 && <= 5. Received 9');
    expect(codeOf(() => a.equals("x" as never))).toBe(
      `ERR_INVALID_ARG_TYPE: The "otherBuffer" argument must be an instance of Buffer or Uint8Array. Received type string ('x')`,
    );
  });

  it("share its memory", () => {
    const buffer = Buffer.from("abcdef");
    const part = buffer.slice(-4, "4" as never);
    part[0] = 0x21;
    expect(part).toBeInstanceOf(Buffer);
    expect(part.toString()).toBe("!d");
    expect(buffer.toString()).toBe("ab!def");
    expect((part as any).parent).toBe(buffer.buffer);
  });
});

describe("a Buffer that is shown", () => {
  it("is cut off, and has what was added to it", () => {
    expect(inspect(Buffer.from("abc"))).toBe("<Buffer 61 62 63>");
    expect(inspect(Buffer.alloc(52))).toBe(`<Buffer ${"00 ".repeat(50)}... 2 more bytes>`);
    expect(inspect(Object.assign(Buffer.from("a"), { path: "/x", deep: { a: 1 } }))).toBe("<Buffer 61, path: '/x', deep: { a: 1 }>");
    const before = bufferModule.INSPECT_MAX_BYTES;
    bufferModule.INSPECT_MAX_BYTES = 1;
    expect(inspect(Buffer.from("ab"))).toBe("<Buffer 61 ... 1 more byte>");
    bufferModule.INSPECT_MAX_BYTES = before;
  });
});
