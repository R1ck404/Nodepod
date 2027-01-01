import { once } from "node:events";
import realZlib from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { Buffer } from "../polyfills/buffer";
import { Transform } from "../polyfills/stream";
import zlib, { preloadBrotli, type ZlibStream } from "../polyfills/zlib";

const text = "All work and no play makes Jack a dull boy. ".repeat(3000);
const random = Buffer.alloc(100_000);
for (let i = 0, seed = 1; i < random.length; i++) {
  seed = (seed * 1103515245 + 12345) >>> 0;
  random[i] = seed >>> 16;
}

const PAIRS = [
  ["gzip", "gunzip"],
  ["deflate", "inflate"],
  ["deflateRaw", "inflateRaw"],
  ["gzip", "unzip"],
  ["deflate", "unzip"],
  ["brotliCompress", "brotliDecompress"],
] as const;

const create = (name: string, options?: object): ZlibStream =>
  (zlib as any)[`create${name[0].toUpperCase()}${name.slice(1)}`](options);

async function collect(stream: ZlibStream, parts: Uint8Array[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  for (const part of parts) stream.write(part);
  stream.end();
  await once(stream as any, "end");
  return Buffer.concat(chunks) as Buffer;
}

function split(data: Uint8Array, size: number): Uint8Array[] {
  return Array.from({ length: Math.ceil(data.length / size) }, (_, i) => data.subarray(i * size, (i + 1) * size));
}

const thrownBy = (run: () => unknown): any => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("It didn't throw");
};

beforeAll(async () => {
  expect(await preloadBrotli()).toBe(true);
});

describe("zlib and Node's own", () => {
  const settings: object[] = [
    {}, { level: 0 }, { level: 1 }, { level: 9 }, { memLevel: 1 }, { windowBits: 9 }, { strategy: 2 }, { strategy: 4 },
    { dictionary: Buffer.from(text.slice(0, 500)) }, { chunkSize: 100 },
  ];
  for (const [compress, decompress] of PAIRS) {
    it(`read what the other wrote: ${compress}, ${decompress}`, async () => {
      for (const options of compress === "brotliCompress" ? [{}, { params: { 1: 3 } }] : settings) {
        for (const data of [Buffer.alloc(0), Buffer.from(text), random]) {
          const ours = (zlib as any)[`${compress}Sync`](data, { ...options });
          const theirs = (realZlib as any)[`${compress}Sync`](data, { ...options });
          expect(data.equals((realZlib as any)[`${decompress}Sync`](ours, { ...options }))).toBe(true);
          expect(data.equals((zlib as any)[`${decompress}Sync`](theirs, { ...options }))).toBe(true);
          expect(data.equals(await collect(create(decompress, { ...options }), split(theirs, 1000)))).toBe(true);
          const streamed = await collect(create(compress, { ...options }), split(data, 30_000));
          expect(data.equals((realZlib as any)[`${decompress}Sync`](streamed, { ...options }))).toBe(true);
        }
      }
    });
  }
});

describe("zlib's streams", () => {
  it("hand over what they have, before the end", async () => {
    const compressor = zlib.createDeflateRaw();
    const decompressor = zlib.createInflateRaw();
    compressor.pipe(decompressor as any);
    for (const message of ["first", "second", text]) {
      const received: Buffer[] = [];
      const onData = (chunk: Buffer) => received.push(chunk);
      decompressor.on("data", onData);
      compressor.write(message);
      await new Promise<void>((resolve) => compressor.flush(2, () => resolve()));
      await new Promise((resolve) => setTimeout(resolve));
      decompressor.off("data", onData);
      expect(Buffer.concat(received).toString()).toBe(message);
    }
  });

  it("read a gzip file with more than one part, and zeros at the end", async () => {
    const parts = [zlib.gzipSync("one "), zlib.gzipSync("two "), zlib.gzipSync("three"), Buffer.alloc(20)];
    const file = Buffer.concat(parts);
    expect(zlib.gunzipSync(file).toString()).toBe("one two three");
    for (const size of [1, 7, parts[0].length, 1000]) {
      expect((await collect(zlib.createGunzip(), split(file, size))).toString()).toBe("one two three");
    }
  });

  it("stop at the end of what was compressed", async () => {
    const file = Buffer.concat([zlib.deflateSync("the end"), Buffer.from("and then this")]);
    expect(zlib.inflateSync(file).toString()).toBe("the end");
    const stream = zlib.createInflate();
    expect((await collect(stream, [file])).toString()).toBe("the end");
    expect(stream.bytesWritten).toBe(zlib.deflateSync("the end").length);
    const strict = zlib.createInflate({ rejectGarbageAfterEnd: true });
    strict.end(file);
    const [error] = (await once(strict as any, "error")) as [NodeJS.ErrnoException];
    expect(error.code).toBe("ERR_TRAILING_JUNK_AFTER_STREAM_END");
  });

  it("say what is wrong", async () => {
    const cases: Array<[run: () => unknown, message: string, code: string, errno: number]> = [
      [() => zlib.gunzipSync("not gzip"), "incorrect header check", "Z_DATA_ERROR", -3],
      [() => zlib.gunzipSync(zlib.gzipSync(text).subarray(0, 100)), "unexpected end of file", "Z_BUF_ERROR", -5],
      [() => zlib.inflateRawSync(Buffer.from([7, 1, 2])), "invalid block type", "Z_DATA_ERROR", -3],
      [() => zlib.inflateSync(zlib.deflateSync("a", { dictionary: Buffer.from("b") })), "Missing dictionary", "Z_NEED_DICT", 2],
      [() => zlib.brotliDecompressSync(Buffer.alloc(0)), "unexpected end of file", "Z_BUF_ERROR", -5],
    ];
    for (const [run, message, code, errno] of cases) {
      const error = thrownBy(run);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message, code, errno });
    }

    const stream = zlib.createGunzip();
    const events: string[] = [];
    stream.on("error", (error: NodeJS.ErrnoException) => events.push(error.code!));
    stream.on("close", () => events.push("close"));
    stream.write("not gzip");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(["Z_DATA_ERROR", "close"]);

    const late = await new Promise<any>((resolve) => zlib.gunzip("not gzip", (error) => resolve(error)));
    expect(late).toMatchObject({ code: "Z_DATA_ERROR", errno: -3 });
  });

  it("check what they're given", () => {
    const codeOf = (run: () => unknown) => thrownBy(run).code;
    expect(codeOf(() => zlib.createGzip({ level: 10 }))).toBe("ERR_OUT_OF_RANGE");
    expect(codeOf(() => zlib.createGzip({ level: "9" as any }))).toBe("ERR_INVALID_ARG_TYPE");
    expect(codeOf(() => zlib.createGzip({ windowBits: 8 }))).toBe("ERR_OUT_OF_RANGE");
    expect(codeOf(() => zlib.createGzip({ chunkSize: 1 }))).toBe("ERR_OUT_OF_RANGE");
    expect(codeOf(() => zlib.createBrotliCompress({ params: { 99: 1 } }))).toBe("ERR_BROTLI_INVALID_PARAM");
    expect(codeOf(() => zlib.gzipSync(5 as any))).toBe("ERR_INVALID_ARG_TYPE");
    expect(codeOf(() => zlib.gzip("a", undefined as any))).toBe("ERR_INVALID_ARG_TYPE");
    expect(codeOf(() => zlib.crc32(5 as any))).toBe("ERR_INVALID_ARG_TYPE");
  });

  it("end, whatever the flag for every write is", async () => {
    const flags = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
    const compressed = zlib.gzipSync(text);
    expect((await collect(create("gunzip", flags), [compressed])).toString()).toBe(text);
    const start = await collect(create("gunzip", flags), [compressed.subarray(0, 100)]);
    expect(start.length).toBeGreaterThan(0);
    expect(text.startsWith(start.toString())).toBe(true);
  });

  it("don't give the last chunk, if it fits and the checksum is wrong", async () => {
    const damaged = Buffer.from(zlib.deflateSync(random));
    damaged[damaged.length - 1] ^= 255;
    const stream = create("inflate", { chunkSize: random.length });
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.end(damaged);
    const [error] = (await once(stream as any, "error")) as [NodeJS.ErrnoException];
    expect(error).toMatchObject({ code: "Z_DATA_ERROR", message: "incorrect data check" });
    expect(chunks).toEqual([]);
  });

  it("give no more than is allowed", async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(10_000_000));
    expect(thrownBy(() => zlib.gunzipSync(bomb, { maxOutputLength: 1000 })).code).toBe("ERR_BUFFER_TOO_LARGE");
    const error = await new Promise<any>((resolve) => zlib.gunzip(bomb, { maxOutputLength: 1000 }, resolve));
    expect(error.code).toBe("ERR_BUFFER_TOO_LARGE");

    const stream = zlib.createBrotliDecompress();
    stream.end(zlib.brotliCompressSync(Buffer.alloc(50_000_000)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.readableLength).toBeLessThanOrEqual(65536);
    stream.destroy();
  });

  it("can be called without new, and built upon", () => {
    expect((zlib.Gzip as any)()).toBeInstanceOf(zlib.Gzip);
    expect(Object.getPrototypeOf(Object.getPrototypeOf(zlib.Gzip)).prototype).toBe(Object.getPrototypeOf(Object.getPrototypeOf(zlib.Gzip.prototype)));

    // what pngjs does: it has its own stream, and uses the handle
    function Inflate(this: any, options: object) {
      (zlib.Inflate as any).call(this, options);
    }
    Object.setPrototypeOf(Inflate.prototype, zlib.Inflate.prototype);
    const inflate = new (Inflate as any)({ chunkSize: 1000 });
    const input = zlib.deflateSync(text);
    const output: Buffer[] = [];
    let offset = 0;
    let isFull = true;
    while (isFull) {
      const buffer = Buffer.alloc(1000);
      inflate._handle.writeSync(4, input, offset, input.length - offset, buffer, 0, 1000);
      const [room, left] = inflate._writeState;
      output.push(buffer.subarray(0, 1000 - room) as Buffer);
      offset = input.length - left;
      isFull = room === 0;
    }
    expect(Buffer.concat(output).toString()).toBe(text);
  });

  it("go on after _processChunk, if the handle isn't closed", () => {
    // what minizlib does
    const stream = zlib.createGunzip();
    const handle = stream._handle!;
    handle.close = () => {};
    const input = zlib.gzipSync(text);
    const output = split(input, 50).map((part) => {
      // (the next call may use the same buffer)
      const result = Buffer.from(stream._processChunk(part, 0) as Uint8Array);
      stream._handle = handle;
      return result;
    });
    expect(Buffer.concat(output).toString()).toBe(text);
  });

  it("start again with reset()", async () => {
    const stream = zlib.createInflate();
    const received: string[] = [];
    stream.on("data", (chunk: Buffer) => received.push(chunk.toString()));
    for (const word of ["one", "two"]) {
      await new Promise<void>((resolve) => stream.write(zlib.deflateSync(word), () => resolve()));
      stream.reset();
    }
    expect(received).toEqual(["one", "two"]);
  });

  it("keep working when params() changes the level", async () => {
    const stream = zlib.createDeflate({ level: 9 });
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.write("first");
    await new Promise<void>((resolve) => stream.params(0, 0, () => resolve()));
    stream.end(" second");
    await once(stream as any, "end");
    expect(zlib.inflateSync(Buffer.concat(chunks)).toString()).toBe("first second");
  });
});

describe("the zlib module", () => {
  it("has Node's constants, and codes both ways", () => {
    for (const [name, value] of Object.entries(zlib.constants)) expect([name, value]).toEqual([name, (realZlib.constants as any)[name] ?? value]);
    expect((zlib as any).Z_BEST_COMPRESSION).toBe(9);
    expect((zlib as any).codes).toMatchObject({ Z_DATA_ERROR: -3, "-3": "Z_DATA_ERROR" });
    expect(Object.keys(zlib)).not.toContain("Z_BEST_COMPRESSION");
  });

  it("gives the stream with { info: true }", () => {
    const { buffer, engine } = zlib.gzipSync("hello", { info: true }) as any;
    expect(zlib.gunzipSync(buffer).toString()).toBe("hello");
    expect(engine).toBeInstanceOf(zlib.Gzip);
    expect(engine.bytesWritten).toBe(5);
  });

  it("computes crc32 in parts", () => {
    expect(zlib.crc32("hello world")).toBe(0x0d4a1185);
    expect(zlib.crc32(" world", zlib.crc32("hello"))).toBe(0x0d4a1185);
  });
});

describe("a stream", () => {
  it("fails on a push after the end", async () => {
    const stream = new Transform();
    stream.push(null);
    stream.push("too late");
    const [error] = (await once(stream as any, "error")) as [NodeJS.ErrnoException];
    expect(error.code).toBe("ERR_STREAM_PUSH_AFTER_EOF");
  });

  it("flushes after a _final of its own", async () => {
    const order: string[] = [];
    const stream = new Transform({
      final(callback: () => void) {
        order.push("final");
        callback();
      },
      flush(callback: (error: null, data: string) => void) {
        order.push("flush");
        callback(null, "rest");
      },
    });
    stream.on("data", (chunk: Buffer) => order.push(chunk.toString()));
    stream.end();
    await once(stream as any, "end");
    expect(order).toEqual(["final", "flush", "rest"]);
  });
});
