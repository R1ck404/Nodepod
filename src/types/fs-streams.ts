// Types for fs ReadStream/WriteStream. These are old-style function constructors
// (not classes) because graceful-fs uses .apply(this, arguments) which breaks classes.

import type { Readable, Writable } from "../polyfills/stream.js";

interface FsStreamOptions {
  encoding?: string;
  mode?: number;
  start?: number;
  highWaterMark?: number;
  autoClose?: boolean;
  fd?: number | null;
  [key: string]: unknown;
}

interface FsStreamFields {
  path: string;
  fd: number | null;
  flags: string | number;
  mode: number;
  autoClose: boolean;
  /** not opened yet, or closed again */
  readonly pending: boolean;

  open(): void;
}

/* ---- FsReadStream ---- */

export interface FsReadStreamOptions extends FsStreamOptions {
  flags?: string;
  end?: number;
}

export interface FsReadStreamInstance extends Readable, FsStreamFields {
  flags: string;
  bytesRead: number;
  /** the last position to read, and the next */
  _end: number;
  _pos: number;
}

/* ---- FsWriteStream ---- */

export interface FsWriteStreamOptions extends FsStreamOptions {
  flags?: string | number;
}

export interface FsWriteStreamInstance extends Writable, FsStreamFields {
  bytesWritten: number;
  pos?: number;
}
