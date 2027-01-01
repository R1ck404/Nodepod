// StringDecoder: turns bytes that come in pieces into text, and keeps the start
// of a character back until the rest of it is there.

import { invalidArgType, nodeError } from "../helpers/argument-errors.js";
import { Buffer } from "./buffer.js";

export interface StringDecoder {
  encoding: BufferEncoding;
  write(chunk: string | ArrayBufferView): string;
  end(chunk?: string | ArrayBufferView): string;
  text(chunk: Uint8Array, offset: number): string;
}

const ENCODINGS: Record<string, BufferEncoding> = {
  "utf8": "utf8",
  "utf-8": "utf8",
  "ucs2": "utf16le",
  "ucs-2": "utf16le",
  "utf16le": "utf16le",
  "utf-16le": "utf16le",
  "latin1": "latin1",
  "binary": "latin1",
  "ascii": "ascii",
  "hex": "hex",
  "base64": "base64",
  "base64url": "base64url",
};

const STREAM = { stream: true } as const;
const NOTHING = Buffer.alloc(0);

/** How many bytes at the end have to wait for more. */
function incomplete(encoding: BufferEncoding, bytes: Uint8Array): number {
  const { length } = bytes;
  if (encoding === "base64" || encoding === "base64url") return length % 3;
  if (encoding !== "utf16le") return 0;
  const odd = length % 2;
  // (the first half of a pair)
  return length - odd >= 2 && (bytes[length - odd - 1] & 0xfc) === 0xd8 ? odd + 2 : odd;
}

export const StringDecoder = function StringDecoder(this: any, encoding?: string) {
  if (!this) return;
  this.encoding = encoding ? ENCODINGS[String(encoding).toLowerCase()] : "utf8";
  if (!this.encoding) throw nodeError(TypeError, "ERR_UNKNOWN_ENCODING", `Unknown encoding: ${encoding}`);
  this._reset();
} as unknown as { new (encoding?: string): StringDecoder; prototype: any };

StringDecoder.prototype._reset = function _reset(): void {
  this._rest = NOTHING;
  // (this one keeps what is incomplete itself)
  this._utf8 = this.encoding === "utf8" ? new TextDecoder("utf-8", { ignoreBOM: true }) : undefined;
};

StringDecoder.prototype.write = function write(chunk: string | ArrayBufferView): string {
  if (typeof chunk === "string") return chunk;
  if (!ArrayBuffer.isView(chunk)) throw invalidArgType("buf", "an instance of Buffer, TypedArray, or DataView", chunk);
  const bytes = Buffer.from(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength);
  if (this._utf8) {
    const shared = typeof SharedArrayBuffer !== "undefined" && chunk.buffer instanceof SharedArrayBuffer;
    return this._utf8.decode(shared ? new Uint8Array(bytes) : bytes, STREAM);
  }
  const all = this._rest.length > 0 ? Buffer.concat([this._rest, bytes]) : bytes;
  const end = all.length - incomplete(this.encoding, all);
  this._rest = end === all.length ? NOTHING : Buffer.from(all.subarray(end));
  return all.toString(this.encoding, 0, end);
};

StringDecoder.prototype.end = function end(chunk?: string | ArrayBufferView): string {
  const text = chunk === undefined ? "" : this.write(chunk);
  return text + (this._utf8 ? this._utf8.decode() : this._takeRest());
};

StringDecoder.prototype._takeRest = function _takeRest(): string {
  const rest = this._rest;
  this._rest = NOTHING;
  const end = this.encoding === "utf16le" ? rest.length - (rest.length % 2) : rest.length;
  return rest.toString(this.encoding, 0, end);
};

StringDecoder.prototype.text = function text(chunk: Uint8Array, offset: number): string {
  this._reset();
  return this.write(chunk.slice(offset));
};

export default { StringDecoder };
