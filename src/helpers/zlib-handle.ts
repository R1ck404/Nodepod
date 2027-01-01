// What Node's zlib streams are built on: a handle that compresses or
// decompresses from one buffer to another. Packages use it as well (pngjs and
// minizlib call stream._handle.writeSync()), so it works as Node's does.

import { ZLIB_CONSTANTS } from "../constants/zlib.js";
import { BrotliDecoder, BrotliEncoder, brotliEngine, ensureBrotli } from "./brotli.js";
import { getRegistry } from "./event-loop.js";
import { Deflater, Inflater, type Failure, type Receive } from "./zlib-wasm.js";

const {
  DEFLATE, INFLATE, GZIP, GUNZIP, DEFLATERAW, INFLATERAW, UNZIP, BROTLI_ENCODE,
  Z_NO_FLUSH, Z_FINISH, Z_NEED_DICT, Z_BUF_ERROR, BROTLI_OPERATION_PROCESS, BROTLI_OPERATION_FINISH,
  BROTLI_PARAM_QUALITY,
} = ZLIB_CONSTANTS;

// How much goes in at a time: a little may become a thousand times as much.
const INPUT_SIZE = 32768;

interface Codec {
  ended: boolean;
  failure: Failure | null;
  /** Returns how much it took: all, if the stream goes on and there is room for what comes out. */
  push(input: Uint8Array, flush: number, output: Receive): number;
  whole(input: Uint8Array): Uint8Array | null;
  reset(): void;
  close(): void;
}

/** Decides by the first two bytes whether it's gzip or zlib. */
class Unzipper implements Codec {
  private codec: Codec | null = null;
  // (that may have been the first byte of gzip)
  private sawFirst = false;

  constructor(private readonly create: (wrapper: "gzip" | "zlib") => Codec) {}

  get ended(): boolean {
    return this.codec?.ended ?? false;
  }

  get failure(): Failure | null {
    return this.codec?.failure ?? null;
  }

  push(input: Uint8Array, flush: number, output: Receive): number {
    if (this.codec) return this.codec.push(input, flush, output);
    if (!input.length) return 0;
    const first = this.sawFirst ? 0x1f : input[0];
    const second = input[this.sawFirst ? 0 : 1];
    if (first === 0x1f && second === undefined) {
      this.sawFirst = true;
      return 1;
    }
    this.codec = this.create(first === 0x1f && second === 0x8b ? "gzip" : "zlib");
    if (this.sawFirst) this.codec.push(Uint8Array.of(first), Z_NO_FLUSH, output);
    return this.codec.push(input, flush, output);
  }

  whole(input: Uint8Array): Uint8Array | null {
    if (this.codec || this.sawFirst) return null;
    return this.create(input[0] === 0x1f && input[1] === 0x8b ? "gzip" : "zlib").whole(input);
  }

  reset(): void {
    this.close();
    this.codec = null;
    this.sawFirst = false;
  }

  close(): void {
    this.codec?.close();
  }
}

/** Each kind has its own settings and errors. */
export abstract class CompressionHandle {
  /** Called instead of the callback. */
  onerror: (message: string, errno: number, code: string) => void = () => {};
  protected codec!: Codec;
  // how much room is left in the output, and how much of the input
  private state: Uint32Array = new Uint32Array(2);
  private callback: () => void = () => {};
  // what came out, and didn't fit
  private waiting: Uint8Array[] = [];
  // (of the first of those, how much did)
  private waitingOffset = 0;

  protected abstract readonly noFlush: number;
  /** The flag for the end of the stream. */
  abstract readonly finish: number;
  protected abstract describe(failure: Failure): [message: string, errno: number, code: string];

  protected prepare(codec: Codec, state: Uint32Array, callback: () => void): void {
    this.codec = codec;
    this.state = state;
    this.callback = callback;
  }

  /** Compresses or decompresses as much as fits, and calls back later. */
  write(
    flush: number, input: Uint8Array | null, inputOffset: number, inputLength: number,
    output: Uint8Array, outputOffset: number, outputLength: number,
  ): void {
    const request = getRegistry().register("WASMWork");
    const run = () => {
      const failure = this.run(flush, input, inputOffset, inputLength, output, outputOffset, outputLength);
      queueMicrotask(() => {
        request.close();
        if (failure) this.onerror(...this.describe(failure));
        else this.callback();
      });
    };
    const ready = this.ready();
    if (ready) void ready.then(run);
    else run();
  }

  writeSync(
    flush: number, input: Uint8Array | null, inputOffset: number, inputLength: number,
    output: Uint8Array, outputOffset: number, outputLength: number,
  ): void {
    const failure = this.run(flush, input, inputOffset, inputLength, output, outputOffset, outputLength);
    if (failure) this.onerror(...this.describe(failure));
  }

  /** (not in Node) All of it at once, which is faster. Null if that isn't possible, or goes wrong. */
  whole(input: Uint8Array): Uint8Array | null {
    return this.codec.whole(input);
  }

  protected ready(): Promise<unknown> | null {
    return null;
  }

  private run(
    flush: number, input: Uint8Array | null, inputOffset: number, inputLength: number,
    output: Uint8Array, outputOffset: number, outputLength: number,
  ): Failure | null {
    const { codec, noFlush, finish } = this;
    let used = 0;
    let filled = this.takeWaiting(output, outputOffset, outputLength);
    let isDone = false;
    const receive = (bytes: Uint8Array) => {
      const fitting = Math.min(bytes.length, outputLength - filled);
      if (fitting) output.set(fitting === bytes.length ? bytes : bytes.subarray(0, fitting), outputOffset + filled);
      filled += fitting;
      if (fitting < bytes.length) this.waiting.push(bytes.slice(fitting));
      return filled < outputLength;
    };
    // (a full output may be all there is: what follows is the end, or an error)
    while (!this.waiting.length && !isDone) {
      const length = Math.min(inputLength - used, INPUT_SIZE);
      const isLast = used + length === inputLength;
      const part = input ? input.subarray(inputOffset + used, inputOffset + used + length) : new Uint8Array(0);
      const taken = codec.push(part, isLast ? flush : noFlush, receive);
      used += taken;
      // (what's left is not for this stream, unless there's no room)
      isDone = isLast || taken < length;
    }
    if (!this.waiting.length) {
      if (codec.failure) return codec.failure;
      if (filled < outputLength && flush === finish && !codec.ended) {
        return { errno: Z_BUF_ERROR, message: "unexpected end of file" };
      }
    }
    this.state[0] = outputLength - filled;
    this.state[1] = inputLength - used;
    return null;
  }

  private takeWaiting(output: Uint8Array, offset: number, length: number): number {
    let filled = 0;
    let count = 0;
    for (const bytes of this.waiting) {
      const fitting = bytes.subarray(this.waitingOffset, this.waitingOffset + length - filled);
      output.set(fitting, offset + filled);
      filled += fitting.length;
      this.waitingOffset += fitting.length;
      if (this.waitingOffset < bytes.length) break;
      this.waitingOffset = 0;
      count++;
    }
    if (count) this.waiting.splice(0, count);
    return filled;
  }

  reset(): void {
    this.waiting = [];
    this.waitingOffset = 0;
    this.codec.reset();
  }

  close(): void {
    this.codec.close();
  }
}

const CODES = new Map<number, string>(
  (["Z_NEED_DICT", "Z_ERRNO", "Z_STREAM_ERROR", "Z_DATA_ERROR", "Z_MEM_ERROR", "Z_BUF_ERROR"] as const)
    .map((name) => [ZLIB_CONSTANTS[name], name]),
);

export class ZlibHandle extends CompressionHandle {
  protected readonly noFlush = Z_NO_FLUSH;
  readonly finish = Z_FINISH;
  private dictionary?: Uint8Array;

  constructor(private readonly mode: number) {
    super();
  }

  init(
    windowBits: number, level: number, memLevel: number, strategy: number,
    state: Uint32Array, callback: () => void, dictionary?: ArrayBufferView,
  ): void {
    const preset = dictionary && new Uint8Array(dictionary.buffer, dictionary.byteOffset, dictionary.byteLength);
    this.dictionary = preset;
    const deflate = (wrapper: "raw" | "zlib" | "gzip") =>
      new Deflater({ wrapper, level, windowBits, memLevel, strategy, dictionary: preset });
    const inflate = (wrapper: "raw" | "zlib" | "gzip") => new Inflater({ wrapper, windowBits, dictionary: preset });
    const codecs: Record<number, () => Codec> = {
      [DEFLATE]: () => deflate("zlib"),
      [DEFLATERAW]: () => deflate("raw"),
      [GZIP]: () => deflate("gzip"),
      [INFLATE]: () => inflate("zlib"),
      [INFLATERAW]: () => inflate("raw"),
      [GUNZIP]: () => inflate("gzip"),
      [UNZIP]: () => new Unzipper(inflate),
    };
    this.prepare(codecs[this.mode](), state, callback);
  }

  /** (zlib can change these in the middle of a stream, fast-pako can't: what was set first stays) */
  params(_level: number, _strategy: number): void {}

  protected describe({ errno, message }: Failure): [message: string, errno: number, code: string] {
    const reason = errno === Z_NEED_DICT ? `${this.dictionary?.length ? "Bad" : "Missing"} dictionary` : "Zlib error";
    return [message || reason, errno, CODES.get(errno) ?? "Z_ERRNO"];
  }
}

export class BrotliHandle extends CompressionHandle {
  protected readonly noFlush = BROTLI_OPERATION_PROCESS;
  readonly finish = BROTLI_OPERATION_FINISH;

  constructor(private readonly mode: number) {
    super();
  }

  /** `params` has -1 for what isn't set. Only the quality is used. */
  init(params: Uint32Array, state: Uint32Array, callback: () => void): void {
    const quality = params[BROTLI_PARAM_QUALITY] | 0;
    const codec = this.mode === BROTLI_ENCODE ? new BrotliEncoder(quality < 0 ? undefined : quality) : new BrotliDecoder();
    this.prepare(codec, state, callback);
  }

  params(): void {}

  protected ready(): Promise<unknown> | null {
    return brotliEngine() ? null : ensureBrotli();
  }

  protected describe({ errno, message, code }: Failure): [message: string, errno: number, code: string] {
    return [message ?? "Zlib error", errno, code ?? CODES.get(errno) ?? "ERR_BROTLI_DECOMPRESSION_FAILED"];
  }
}
