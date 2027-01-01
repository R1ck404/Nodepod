// The histograms of perf_hooks. Like the HdrHistogram that Node uses, they
// count values in buckets that keep a number of significant figures, so what
// they give is a bound of a bucket and not always a value that was recorded.

import { inspect } from "../polyfills/inspect.js";
import { invalidArgType, invalidArgValue, nodeError, outOfRange, requireInteger, requireNumber, requireObject } from "./argument-errors.js";
import { nameClasses } from "./class-names.js";

const INT64_MAX = 9223372036854775807n;

/** The number of bits of a whole number up to 2^63. */
const bitLength = (value: number): number =>
  value >= 2 ** 32 ? 64 - Math.clz32(value / 2 ** 32) : 32 - Math.clz32(value);

class Buckets {
  // how often each bucket was hit, by its lowest value
  readonly counts = new Map<number, number>();
  count = 0;
  exceeds = 0;
  min = Infinity;
  max = 0;
  // when recordDelta() was last called
  last = 0;
  private readonly unitBits: number;
  private readonly figureBits: number;
  private sorted: Array<[low: number, count: number]> | null = null;

  constructor(lowest: number, private readonly limit: number, figures: number) {
    this.unitBits = bitLength(lowest) - 1;
    this.figureBits = Math.ceil(Math.log2(2 * 10 ** figures));
  }

  private size(value: number): number {
    return 2 ** Math.max(this.unitBits, bitLength(value) - this.figureBits);
  }
  private low(value: number): number {
    const size = this.size(value);
    return Math.floor(value / size) * size;
  }
  private high(value: number): number {
    return this.low(value) + this.size(value) - 1;
  }
  private middle(low: number): number {
    return low + Math.floor(this.size(low) / 2);
  }

  record(value: number, times = 1): void {
    if (value < 0 || value > this.limit) {
      this.exceeds += times;
      return;
    }
    const low = this.low(value);
    this.counts.set(low, (this.counts.get(low) ?? 0) + times);
    this.count += times;
    if (value < this.min && value > 0) this.min = value;
    if (value > this.max) this.max = value;
    this.sorted = null;
  }

  add(other: Buckets): void {
    for (const [low, count] of other.entries()) this.record(low, count);
    this.exceeds += other.exceeds;
    if (other.count > 0) {
      this.min = Math.min(this.min, other.min);
      this.max = Math.max(this.max, other.max);
    }
  }

  reset(): void {
    this.counts.clear();
    this.count = this.exceeds = this.max = this.last = 0;
    this.min = Infinity;
    this.sorted = null;
  }

  entries(): Array<[low: number, count: number]> {
    return (this.sorted ??= [...this.counts].sort((a, b) => a[0] - b[0]));
  }

  lowest(): number | bigint {
    if (this.counts.has(0)) return 0;
    return this.min === Infinity ? INT64_MAX : this.low(this.min);
  }

  highest(): number {
    return this.max && this.high(this.max);
  }

  mean(): number {
    let sum = 0;
    for (const [low, count] of this.counts) sum += this.middle(low) * count;
    return sum / this.count;
  }

  stddev(): number {
    const mean = this.mean();
    let sum = 0;
    for (const [low, count] of this.counts) sum += (this.middle(low) - mean) ** 2 * count;
    return Math.sqrt(sum / this.count);
  }

  percentile(percentile: number): number {
    const wanted = Math.max(1, Math.floor((percentile / 100) * this.count + 0.5));
    let seen = 0;
    for (const [low, count] of this.entries()) {
      seen += count;
      if (seen >= wanted) return this.high(low);
    }
    return this.high(0);
  }

  /** 0, 50, 75, 87.5 and so on, halfway to 100 each time, until all values are counted. */
  percentiles(): Array<[percentile: number, value: number]> {
    const found: Array<[number, number]> = [];
    let next = 0;
    let seen = 0;
    let value = 0;
    for (const [low, count] of this.entries()) {
      value = low;
      seen += count;
      while (next <= (100 * seen) / this.count) {
        found.push([next, value]);
        const halvings = Math.floor(Math.log(100 / (100 - next)) / Math.log(2)) + 1;
        next += 100 / 2 ** halvings;
        if (seen >= this.count) break;
      }
    }
    found.push([100, value]);
    return found;
  }
}

const made = Symbol("made here");

function illegalConstructor(): Error {
  return nodeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor");
}

function requirePercentile(percentile: unknown): asserts percentile is number {
  requireNumber(percentile, "percentile");
  if (!(percentile > 0 && percentile <= 100)) throw outOfRange("percentile", "> 0 && <= 100", percentile);
}

export class Histogram {
  #buckets: Buckets;

  constructor(key?: unknown, buckets?: Buckets) {
    if (key !== made) throw illegalConstructor();
    this.#buckets = buckets!;
  }

  /** The counts of a histogram; something else is an error. */
  static bucketsOf(histogram: unknown, error: () => Error): Buckets {
    if (!isHistogram(histogram)) throw error();
    return histogram.#buckets;
  }
  static isHistogram(value: unknown): value is Histogram {
    return typeof value === "object" && value !== null && #buckets in value;
  }

  get count(): number { return buckets(this).count; }
  get countBigInt(): bigint { return BigInt(buckets(this).count); }
  get min(): number { return Number(buckets(this).lowest()); }
  get minBigInt(): bigint { return BigInt(buckets(this).lowest()); }
  get max(): number { return buckets(this).highest(); }
  get maxBigInt(): bigint { return BigInt(buckets(this).highest()); }
  get mean(): number { return buckets(this).mean(); }
  get exceeds(): number { return buckets(this).exceeds; }
  get exceedsBigInt(): bigint { return BigInt(buckets(this).exceeds); }
  get stddev(): number { return buckets(this).stddev(); }
  get percentiles(): Map<number, number> { return new Map(buckets(this).percentiles()); }
  get percentilesBigInt(): Map<number, bigint> {
    return new Map(buckets(this).percentiles().map(([percentile, value]) => [percentile, BigInt(value)]));
  }

  percentile(percentile: number): number {
    const found = buckets(this);
    requirePercentile(percentile);
    return found.percentile(percentile);
  }
  percentileBigInt(percentile: number): bigint {
    return BigInt(this.percentile(percentile));
  }
  reset(): void {
    buckets(this).reset();
  }

  toJSON(): object {
    const { count, min, max, mean, exceeds, stddev, percentiles } = this;
    return { count, min, max, mean, exceeds, stddev, percentiles: Object.fromEntries(percentiles) };
  }

  [Symbol.for("nodejs.util.inspect.custom")](depth: number, options: { depth?: number | null }): unknown {
    if (depth < 0) return this;
    const { min, max, mean, exceeds, stddev, count, percentiles } = this;
    return `Histogram ${inspect(
      { min, max, mean, exceeds, stddev, count, percentiles },
      { ...options, depth: options.depth == null ? null : options.depth - 1 },
    )}`;
  }
}

export const isHistogram = Histogram.isHistogram;

const invalidThis = (type: string) => () => nodeError(TypeError, "ERR_INVALID_THIS", `Value of "this" must be of type ${type}`);
const buckets = (histogram: unknown): Buckets => Histogram.bucketsOf(histogram, invalidThis("Histogram"));

export class RecordableHistogram extends Histogram {
  record(value: number | bigint): void {
    const into = recordable(this);
    if (typeof value !== "bigint") requireInteger(value, "val", 1);
    else if (value < 1n || value > INT64_MAX) throw nodeError(RangeError, "ERR_OUT_OF_RANGE", "value is out of range");
    into.record(Number(value));
  }
  /** Records the nanoseconds since the last call. */
  recordDelta(): void {
    const into = recordable(this);
    const now = performance.now() * 1e6;
    if (into.last > 0) into.record(Math.max(0, Math.round(now - into.last)));
    into.last = now;
  }
  add(other: RecordableHistogram): void {
    const into = recordable(this);
    if (!(other instanceof RecordableHistogram)) throw invalidArgType("other", "an instance of RecordableHistogram", other);
    into.add(buckets(other));
  }
}

const recordable = (histogram: unknown): Buckets =>
  Histogram.bucketsOf(histogram instanceof RecordableHistogram ? histogram : null, invalidThis("RecordableHistogram"));

export interface HistogramOptions {
  lowest?: number | bigint;
  highest?: number | bigint;
  figures?: number;
}

export function createHistogram(options: HistogramOptions = {}): RecordableHistogram {
  requireObject(options, "options");
  const { lowest = 1, highest = Number.MAX_SAFE_INTEGER, figures = 3 } = options;
  if (typeof lowest !== "bigint") requireInteger(lowest, "options.lowest", 1);
  if (typeof highest !== "bigint") {
    requireInteger(highest, "options.highest", 2 * Number(lowest));
  } else if (Number(highest) < 2 * Number(lowest)) {
    throw Object.assign(new RangeError(invalidArgValue("options.highest", highest).message), { code: "ERR_INVALID_ARG_VALUE" });
  }
  requireInteger(figures, "options.figures", 1, 5);
  return new RecordableHistogram(made, new Buckets(Number(lowest), Number(highest), figures));
}

/** How long the event loop takes to get to a timer, in nanoseconds (the time of the timer included, as in Node). */
export class ELDHistogram extends Histogram {
  #resolution: number;
  #timer: { unref(): unknown } | null = null;

  constructor(key?: unknown, resolution = 10) {
    super(key, new Buckets(1, 3.6e12, 3));
    this.#resolution = resolution;
  }

  enable(): boolean {
    if (this.#timer) return false;
    const into = buckets(this);
    let last = performance.now();
    this.#timer = (globalThis.setInterval as any)(() => {
      const now = performance.now();
      if (now > last) into.record(Math.round((now - last) * 1e6));
      last = now;
    }, this.#resolution);
    this.#timer!.unref?.();
    return true;
  }

  disable(): boolean {
    if (!this.#timer) return false;
    clearInterval(this.#timer as any);
    this.#timer = null;
    return true;
  }
}

nameClasses({ Histogram, RecordableHistogram, ELDHistogram });

export function monitorEventLoopDelay(options: { resolution?: number } = {}): ELDHistogram {
  requireObject(options, "options");
  const { resolution = 10 } = options;
  requireInteger(resolution, "options.resolution", 1);
  return new ELDHistogram(made, resolution);
}
