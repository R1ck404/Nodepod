// Brotli, for Node's zlib: brotli-wasm compresses and decompresses. It loads
// in the background; until then, a decoder in JavaScript can decompress.

import { CDN_BROTLI_WASM, cdnImport } from "../constants/cdn-urls.js";
import { ZLIB_CONSTANTS } from "../constants/zlib.js";
import { Buffer } from "../polyfills/buffer.js";
import { getRegistry } from "./event-loop.js";
import type { Failure, Receive } from "./zlib-wasm.js";

interface StreamResult {
  buf: Uint8Array;
  code: number;
  input_offset: number;
}

export interface BrotliEngine {
  compress(input: Uint8Array, options?: { quality?: number }): Uint8Array;
  decompress(input: Uint8Array): Uint8Array;
  CompressStream: new (quality?: number) => {
    compress(input: Uint8Array | undefined, outputSize: number): StreamResult;
    free(): void;
  };
  DecompressStream: new () => {
    decompress(input: Uint8Array, outputSize: number): StreamResult;
    free(): void;
  };
}

// brotli-wasm's BrotliStreamResultCode
const SUCCESS = 1;
const NEEDS_MORE_OUTPUT = 3;

const { BROTLI_OPERATION_FINISH, BROTLI_DEFAULT_QUALITY } = ZLIB_CONSTANTS;
const CHUNK_SIZE = 65536;

let engine: BrotliEngine | null = null;
let loading: Promise<BrotliEngine | null> | null = null;

async function loadEngine(): Promise<BrotliEngine | null> {
  // a browser gets it from a CDN (cdnImport hides the import from bundlers)
  try {
    const mod = await cdnImport(CDN_BROTLI_WASM);
    if (typeof mod.default === "function") {
      // (its functions exist once it has loaded the .wasm file)
      await mod.default();
      engine = mod as BrotliEngine;
    } else {
      engine = (await mod.default) as BrotliEngine;
    }
    return engine;
  } catch {
    // no network, or not a browser
  }
  // Node has the package
  try {
    const { createRequire } = await import(/* @vite-ignore */ "node:module");
    const { cwd } = await import(/* @vite-ignore */ "node:process");
    engine = createRequire(cwd() + "/package.json")("brotli-wasm") as BrotliEngine;
    return engine;
  } catch {
    return null;
  }
}

export function brotliEngine(): BrotliEngine | null {
  return engine;
}

/** Loads it, if that didn't work before. */
export async function ensureBrotli(): Promise<BrotliEngine | null> {
  if (engine) return engine;
  if (loading) {
    const loaded = await loading;
    if (loaded) return loaded;
  }
  const handle = getRegistry().register("WASMWork");
  loading = loadEngine().finally(() => handle.close());
  return loading;
}

// It unpacks a dictionary of 120 KB when it's evaluated, which took every
// process ~10 ms while hardly any needs it: so only when it's called.
declare const require: (id: string) => unknown;
let decompressSlowly: ((input: Uint8Array) => Uint8Array | null) | null = null;

function decompress(input: Uint8Array): Uint8Array | null {
  try {
    if (engine) return engine.decompress(input);
    decompressSlowly ??= require("brotli/decompress") as (input: Uint8Array) => Uint8Array | null;
    return decompressSlowly(Buffer.from(input.buffer as ArrayBuffer, input.byteOffset, input.length));
  } catch {
    return null;
  }
}

const isErrorName = /^BROTLI_DECODER(_ERROR_\w+)$/;
const ERROR_NAMES = new Map(
  Object.entries(ZLIB_CONSTANTS).flatMap(([name, value]) => {
    const error = isErrorName.exec(name);
    return error ? [[value, `ERR_${error[1]}`] as const] : [];
  }),
);

/** brotli-wasm has the decoder's number for it in its text. */
function toFailure(error: unknown): Failure {
  const errno = Number(/-\d+/.exec(String(error))?.[0] ?? ZLIB_CONSTANTS.BROTLI_DECODER_ERROR_UNREACHABLE);
  return { errno, message: "Decompression failed", code: ERROR_NAMES.get(errno) };
}

export class BrotliEncoder {
  ended = false;
  failure: Failure | null = null;
  private stream: InstanceType<BrotliEngine["CompressStream"]> | null = null;

  constructor(private readonly quality: number = BROTLI_DEFAULT_QUALITY) {}

  // (brotli-wasm has no way to flush: what it keeps comes out later)
  push(input: Uint8Array, operation: number, output: Receive): number {
    if (this.ended) return 0;
    if (!engine) {
      const message = "Brotli WASM not loaded yet. Use async brotliCompress() or await preloadBrotli() first.";
      this.failure = { errno: ZLIB_CONSTANTS.Z_ERRNO, message, code: "ERR_ZLIB_INITIALIZATION_FAILED" };
      return 0;
    }
    this.stream ??= new engine.CompressStream(this.quality);
    let taken = 0;
    while (taken < input.length) {
      const result = this.stream.compress(input.subarray(taken), CHUNK_SIZE);
      taken += result.input_offset;
      if (result.buf.length) output(result.buf);
    }
    while (operation === BROTLI_OPERATION_FINISH && !this.ended) {
      const result = this.stream.compress(undefined, CHUNK_SIZE);
      if (result.buf.length) output(result.buf);
      this.ended = result.code === SUCCESS;
    }
    return taken;
  }

  whole(input: Uint8Array): Uint8Array | null {
    return this.stream || !engine ? null : engine.compress(input, { quality: this.quality });
  }

  reset(): void {
    this.close();
    this.ended = false;
    this.failure = null;
  }

  close(): void {
    this.stream?.free();
    this.stream = null;
  }
}

export class BrotliDecoder {
  ended = false;
  failure: Failure | null = null;
  private stream: InstanceType<BrotliEngine["DecompressStream"]> | null = null;
  // the decoder in JavaScript needs all of it at once
  private waiting: Uint8Array[] | null = null;

  push(input: Uint8Array, operation: number, output: Receive): number {
    if (this.ended || this.failure) return 0;
    if (!engine || this.waiting) return this.collect(input, operation, output);
    this.stream ??= new engine.DecompressStream();
    let taken = 0;
    // (a few hundred bytes may become gigabytes: it goes on when there's room)
    let hasRoom = true;
    try {
      for (let code = NEEDS_MORE_OUTPUT; code === NEEDS_MORE_OUTPUT && hasRoom; ) {
        const result = this.stream.decompress(input.subarray(taken), CHUNK_SIZE);
        ({ code } = result);
        taken += result.input_offset;
        if (result.buf.length) hasRoom = output(result.buf);
        this.ended = code === SUCCESS;
      }
    } catch (error) {
      this.failure = toFailure(error);
    }
    return taken;
  }

  private collect(input: Uint8Array, operation: number, output: Receive): number {
    this.waiting ??= [];
    this.waiting.push(input.slice());
    if (operation !== BROTLI_OPERATION_FINISH) return input.length;
    const result = decompress(Buffer.concat(this.waiting));
    if (result) output(result);
    else this.failure = { errno: ZLIB_CONSTANTS.BROTLI_DECODER_ERROR_UNREACHABLE, message: "Decompression failed" };
    this.ended = true;
    return input.length;
  }

  whole(input: Uint8Array): Uint8Array | null {
    return this.stream || this.waiting ? null : decompress(input);
  }

  reset(): void {
    this.close();
    this.ended = false;
    this.failure = null;
  }

  close(): void {
    this.stream?.free();
    this.stream = null;
    this.waiting = null;
  }
}
