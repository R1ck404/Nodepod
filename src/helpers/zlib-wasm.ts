// zlib's deflate() and inflate(), for Node's zlib streams: bytes go in, and
// what came out so far is there at once. fast-pako has both as WebAssembly, but
// its own functions are pako's: they keep output back until a chunk is full,
// and read on after the end of a stream. So this uses the module inside.

// @ts-expect-error (it has no types)
import { boot, packed, size } from "../../node_modules/pako/fastzlib.wasm.mjs";

// fast-pako's rust/src/lib.rs (pointers and sizes are numbers of bytes)
interface Core {
  memory: WebAssembly.Memory;
  fz_res(): number;
  def_init(
    previous: number, level: number, flags: number, wrap: number, windowLog: number, hashLog: number,
    hashShift: number, literalLog: number, isStream: number, header: number,
  ): number;
  def_input(session: number, size: number): number;
  def_set_header(session: number, offset: number, size: number, crc: number, crcStart: number): void;
  def_set_dict(session: number, size: number, check: number, hasCheck: number): number;
  def_push(session: number, size: number, flush: number, chunkSize: number, external: number): number;
  def_res(session: number): void;
  def_trim(session: number, keep: number): void;
  def_destroy(session: number): void;
  inf_init(previous: number, wrap: number, windowBits: number, isStream: number): number;
  inf_input(session: number, size: number): number;
  inf_set_dict(session: number, size: number, isRaw: number, external: number, id: number): number;
  inf_push(session: number, size: number, flush: number, flags: number, chunkSize: number): number;
  inf_trim(session: number, keep: number): void;
  inf_destroy(session: number): void;
}

// its answers, as 32-bit numbers after fz_res()
const ENDED = 1;
const STATUS = 2;
const MESSAGE = 3;
const OUTPUT = 4;
const OUTPUT_SIZE = 5;
const CHECK = 6;
const NEXT_IN = 8;
const NEXT_OUT = 10;

// zlib's own words, by fast-pako's number for them
const INFLATE_MESSAGES = [
  "",
  "incorrect header check",
  "unknown compression method",
  "invalid window size",
  "unknown header flags set",
  "header crc mismatch",
  "invalid block type",
  "invalid stored block lengths",
  "too many length or distance symbols",
  "invalid code lengths set",
  "invalid bit length repeat",
  "invalid code -- missing end-of-block",
  "invalid literal/lengths set",
  "invalid distances set",
  "invalid literal/length code",
  "invalid distance code",
  "invalid distance too far back",
  "incorrect data check",
  "incorrect length check",
];

const Z_FINISH = 4;
const CHUNK_SIZE = 65536;
// sessions are used again, without the buffers that grew large
const MAX_FREE = 4;
const KEPT_SIZE = 1 << 20;

let core: Core | null = null;
let answers = 0;
let receive: (at: number, length: number) => void = () => {};
let bytes = new Uint8Array(0);
let words = new Uint32Array(0);

/** (the memory gets a new buffer when it grows) */
function refresh(): void {
  const { buffer } = core!.memory;
  if (bytes.buffer === buffer) return;
  bytes = new Uint8Array(buffer);
  words = new Uint32Array(buffer);
}

function answer(field: number): number {
  return words[answers + field];
}

// The module is compressed, and written as text: a small one unpacks it.
function load(): Core {
  const binary = atob(boot);
  const unpacker = new WebAssembly.Instance(
    new WebAssembly.Module(Uint8Array.from(binary, (char) => char.charCodeAt(0))),
  ).exports as {
    memory: WebAssembly.Memory;
    text(at: number, size: number): number;
    inflate(at: number, size: number, to: number, toSize: number): number;
  };
  const at = unpacker.memory.grow(Math.ceil((packed.length + 8 + size) / 65536)) * 65536;
  new TextEncoder().encodeInto(packed, new Uint8Array(unpacker.memory.buffer, at, packed.length));
  const to = at + packed.length + 8;
  unpacker.inflate(at, unpacker.text(at, packed.length), to, size);
  core = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(unpacker.memory.buffer, to, size)), {
    env: {
      js_emit: (_kind: number, at: number, length: number) => receive(at, length),
      js_op(): never {
        throw new Error("zlib's input can't be read");
      },
    },
  }).exports as unknown as Core;
  answers = core.fz_res() >> 2;
  refresh();
  return core;
}

/** Nothing, zlib's own header and check, or gzip's. */
export type Wrapper = "raw" | "zlib" | "gzip";

/** Why it can't go on: a number for it, and words if zlib or Brotli has them. */
export interface Failure {
  errno: number;
  message?: string;
  code?: string;
}

/** Gets a view of the module's memory: what it needs later, it must copy. Returns whether there's room for more. */
export type Receive = (output: Uint8Array) => boolean;

const freeDeflaters: number[] = [];
const freeInflaters: number[] = [];

// what was never closed, and isn't used any more
const abandoned = typeof FinalizationRegistry === "function"
  ? new FinalizationRegistry<() => void>((destroy) => destroy())
  : null;

/** A stream of bytes that is compressed, or decompressed. */
abstract class Session {
  /** The stream is complete: what follows isn't part of it. */
  ended = false;
  failure: Failure | null = null;
  protected readonly core = core ?? load();
  protected session = 0;
  // how much of the chunk that is being filled was handed over already
  private taken = 0;

  protected abstract readonly free: number[];
  protected abstract readonly destroy: (session: number) => void;
  protected abstract readonly trim: (session: number, keep: number) => void;
  /** Where the input goes: it may be of this size. */
  protected abstract readonly inputOf: (session: number, size: number) => number;
  protected abstract start(previous: number, isStream: boolean): void;
  protected abstract run(size: number, flush: number): void;

  private open(isStream: boolean): void {
    this.taken = 0;
    this.ended = false;
    this.start(this.session || this.free.pop() || 0, isStream);
  }

  protected put(input: Uint8Array): void {
    const at = this.inputOf(this.session, input.length);
    refresh();
    bytes.set(input, at);
  }

  private process(input: Uint8Array, flush: number): void {
    this.put(input);
    this.run(input.length, flush);
    refresh();
    this.ended = answer(ENDED) !== 0;
    const errno = this.ended ? answer(STATUS) | 0 : 0;
    if (errno) this.failure = { errno, message: INFLATE_MESSAGES[answer(MESSAGE)] };
  }

  /** Takes input, and hands over all that comes out of it. Returns how much it took. */
  push(input: Uint8Array, flush: number, output: Receive): number {
    if (this.failure) return 0;
    if (!this.session) {
      this.open(true);
      abandoned?.register(this, this.destroy.bind(null, this.session), this);
    } else if (this.ended) {
      if (!this.startsAgain(input)) return 0;
      this.open(true);
    }
    receive = (at, length) => {
      refresh();
      if (length > this.taken) output(bytes.subarray(at + this.taken, at + length));
      this.taken = 0;
    };
    this.process(input, flush);
    if (this.ended && !this.failure) return answer(NEXT_IN);
    // the chunk isn't full yet, but it may take long before there's more
    const at = answer(OUTPUT);
    const filled = answer(NEXT_OUT);
    if (filled > this.taken) output(bytes.subarray(at + this.taken, at + filled));
    this.taken = filled;
    return input.length;
  }

  protected startsAgain(_input: Uint8Array): boolean {
    return false;
  }

  /** What comes out of input that is all there is. Null if it's wrong, or not complete. */
  whole(input: Uint8Array): Uint8Array | null {
    if (this.session) return null;
    this.open(false);
    this.process(input, Z_FINISH);
    const at = answer(OUTPUT);
    const output = this.ended && !this.failure ? bytes.slice(at, at + answer(OUTPUT_SIZE)) : null;
    this.reset();
    return output;
  }

  /** The next input begins another stream. */
  reset(): void {
    this.close();
    this.ended = false;
    this.failure = null;
  }

  close(): void {
    const { session, free } = this;
    if (!session) return;
    this.session = 0;
    abandoned?.unregister(this);
    if (free.length < MAX_FREE) {
      this.trim(session, KEPT_SIZE);
      free.push(session);
    } else {
      this.destroy(session);
    }
  }
}

export interface DeflateSettings {
  wrapper: Wrapper;
  level: number;
  windowBits: number;
  memLevel: number;
  strategy: number;
  dictionary?: Uint8Array;
}

export class Deflater extends Session {
  protected readonly free = freeDeflaters;
  protected readonly destroy = this.core.def_destroy;
  protected readonly trim = this.core.def_trim;
  protected readonly inputOf = this.core.def_input;

  constructor(private readonly settings: DeflateSettings) {
    super();
  }

  // (as deflateInit2() and deflateSetDictionary())
  protected start(previous: number, isStream: boolean): void {
    const { wrapper, strategy, memLevel } = this.settings;
    const level = this.settings.level === -1 ? 6 : this.settings.level;
    const windowBits = Math.max(9, this.settings.windowBits);
    const dictionary = wrapper === "gzip" || !this.settings.dictionary?.length ? null : this.settings.dictionary;
    const isFast = strategy >= 2 || level < 2;
    const speed = isFast ? 0 : level < 6 ? 1 : level === 6 ? 2 : 3;
    const zlibHeader = ((8 + ((windowBits - 8) << 4)) << 8) | (speed << 6) | (dictionary ? 0x20 : 0);
    const header = zlibHeader + 31 - (zlibHeader % 31);
    const gzipFlags = level === 9 ? 2 : isFast ? 4 : 0;
    this.session = this.core.def_init(
      previous,
      level,
      (level === 0 ? 1 : 2) | (strategy > 0 ? 2 << strategy : 0),
      { raw: 0, zlib: 1, gzip: 2 }[wrapper],
      windowBits,
      memLevel + 7,
      Math.trunc((memLevel + 9) / 3),
      memLevel + 6,
      isStream ? 1 : 0,
      wrapper === "gzip" ? (2 << 16) | gzipFlags : wrapper === "zlib" && !dictionary ? (1 << 16) | header : 0,
    );
    if (!dictionary) return;
    this.put(dictionary);
    this.core.def_set_dict(this.session, dictionary.length, 0, 0);
    if (wrapper === "raw") return;
    // the header has the dictionary's checksum
    this.core.def_res(this.session);
    refresh();
    const check = answer(CHECK);
    this.put(Uint8Array.of(header >> 8, header, check >>> 24, check >>> 16, check >>> 8, check));
    this.core.def_set_header(this.session, 0, 6, 0, 0);
  }

  protected run(size: number, flush: number): void {
    this.core.def_push(this.session, size, flush, CHUNK_SIZE, 0);
  }
}

export interface InflateSettings {
  wrapper: Wrapper;
  /** 0: the stream says it itself. */
  windowBits: number;
  dictionary?: Uint8Array;
}

// The bits are zlib's: 1 to expect its header, 2 for gzip's, 4 to compare checksums.
// fast-pako starts again after the end of a stream if the number is above 0,
// which Node only does for gzip: a file may have more than one part.
const WRAPS = { raw: 0, zlib: 5 - 8, gzip: 6 };

export class Inflater extends Session {
  protected readonly free = freeInflaters;
  protected readonly destroy = this.core.inf_destroy;
  protected readonly trim = this.core.inf_trim;
  protected readonly inputOf = this.core.inf_input;

  constructor(private readonly settings: InflateSettings) {
    super();
  }

  protected start(previous: number, isStream: boolean): void {
    const { wrapper, windowBits, dictionary } = this.settings;
    this.session = this.core.inf_init(previous, WRAPS[wrapper], windowBits, isStream ? 1 : 0);
    if (!dictionary || wrapper === "gzip") return;
    this.put(dictionary);
    this.core.inf_set_dict(this.session, dictionary.length, wrapper === "raw" ? 1 : 0, 0, 0);
  }

  // (only the end of a block could be a place to stop: no reason to flush)
  protected run(size: number): void {
    this.core.inf_push(this.session, size, 0, 0, CHUNK_SIZE);
  }

  protected startsAgain(input: Uint8Array): boolean {
    return this.settings.wrapper === "gzip" && input.length > 0 && input[0] !== 0;
  }
}
