// fs.Stats: what stat() gives. As in Node, what kind of file it is follows
// from `mode`, and the dates are made when they are read.

import { withName } from "./class-names.js";

const TYPE_BITS = 0o170000;

interface DateOf {
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;
}

class StatsBase<T extends number | bigint> {
  declare atime: Date;
  declare mtime: Date;
  declare ctime: Date;
  declare birthtime: Date;
  declare atimeMs: T;
  declare mtimeMs: T;
  declare ctimeMs: T;
  declare birthtimeMs: T;

  constructor(
    public dev: T,
    public mode: T,
    public nlink: T,
    public uid: T,
    public gid: T,
    public rdev: T,
    public blksize: T,
    public ino: T,
    public size: T,
    public blocks: T,
  ) {}

  isDirectory(): boolean {
    return (Number(this.mode) & TYPE_BITS) === 0o040000;
  }
  isFile(): boolean {
    return (Number(this.mode) & TYPE_BITS) === 0o100000;
  }
  isBlockDevice(): boolean {
    return (Number(this.mode) & TYPE_BITS) === 0o060000;
  }
  isCharacterDevice(): boolean {
    return (Number(this.mode) & TYPE_BITS) === 0o020000;
  }
  isSymbolicLink(): boolean {
    return (Number(this.mode) & TYPE_BITS) === 0o120000;
  }
  isFIFO(): boolean {
    return (Number(this.mode) & TYPE_BITS) === 0o010000;
  }
  isSocket(): boolean {
    return (Number(this.mode) & TYPE_BITS) === 0o140000;
  }
}

for (const name of ["atime", "mtime", "ctime", "birthtime"] as const) {
  const keep = (stats: DateOf, value: unknown) => {
    // not enumerable: Object.keys() of a stat doesn't change by reading it
    Object.defineProperty(stats, name, { value, writable: true, configurable: true });
    return value;
  };
  Object.defineProperty(StatsBase.prototype, name, {
    get(this: StatsBase<number | bigint>) {
      return keep(this, new Date(Math.round(Number(this[`${name}Ms`]))));
    },
    set(this: StatsBase<number | bigint>, value: unknown) {
      keep(this, value);
    },
    enumerable: true,
    configurable: true,
  });
}

function toNs(ms: number): bigint {
  return BigInt(Math.trunc(ms)) * 1000000n;
}

export class Stats extends StatsBase<number> {
  static { withName("Stats", this); }

  constructor(
    dev: number, mode: number, nlink: number, uid: number, gid: number, rdev: number, blksize: number,
    ino: number, size: number, blocks: number,
    atimeMs: number, mtimeMs: number, ctimeMs: number, birthtimeMs: number,
  ) {
    super(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks);
    this.atimeMs = atimeMs;
    this.mtimeMs = mtimeMs;
    this.ctimeMs = ctimeMs;
    this.birthtimeMs = birthtimeMs;
  }

  // Node has these on BigIntStats only; users of MemoryVolume read them here
  get atimeNs(): bigint {
    return toNs(this.atimeMs);
  }
  get mtimeNs(): bigint {
    return toNs(this.mtimeMs);
  }
  get ctimeNs(): bigint {
    return toNs(this.ctimeMs);
  }
  get birthtimeNs(): bigint {
    return toNs(this.birthtimeMs);
  }
}

/** What stat() gives with `{ bigint: true }`. */
export class BigIntStats extends StatsBase<bigint> {
  static { withName("BigIntStats", this); }

  declare atimeNs: bigint;
  declare mtimeNs: bigint;
  declare ctimeNs: bigint;
  declare birthtimeNs: bigint;

  constructor(stats: Stats) {
    super(
      BigInt(stats.dev), BigInt(stats.mode), BigInt(stats.nlink), BigInt(stats.uid), BigInt(stats.gid),
      BigInt(stats.rdev), BigInt(stats.blksize), BigInt(stats.ino), BigInt(stats.size), BigInt(stats.blocks),
    );
    this.atimeMs = BigInt(Math.trunc(stats.atimeMs));
    this.mtimeMs = BigInt(Math.trunc(stats.mtimeMs));
    this.ctimeMs = BigInt(Math.trunc(stats.ctimeMs));
    this.birthtimeMs = BigInt(Math.trunc(stats.birthtimeMs));
    this.atimeNs = stats.atimeNs;
    this.mtimeNs = stats.mtimeNs;
    this.ctimeNs = stats.ctimeNs;
    this.birthtimeNs = stats.birthtimeNs;
  }
}
