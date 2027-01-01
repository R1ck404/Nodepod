// http.OutgoingMessage: a message that is still to be sent, its headers and what follows them.
// ServerResponse and ClientRequest are made from it, as in Node. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { invalidArgType, invalidArgValue, nodeError, requireString } from "../helpers/argument-errors.js";
import { Buffer } from "./buffer.js";
import { Stream } from "./stream.js";

export type HeaderValue = string | number | readonly string[];
type Done = (error?: Error | null) => void;

/**
 * Takes a message that doesn't go over a socket: the other side is in this
 * browser too, or is reached with fetch(). A message without one is written to
 * its socket as text, as in Node.
 */
export interface Delivery {
  /** The headers are settled, and go out before anything else. */
  head(): void;
  /** False if it has enough for now: drained() says when it can go on. */
  body(bytes: Uint8Array): boolean;
  /** Everything is there. `sent` is called when it has gone out. */
  end(sent: () => void): void;
}
export const kDelivery = Symbol("delivery");

export interface OutgoingMessage extends Stream {
  writable: boolean;
  destroyed: boolean;
  readonly headersSent: boolean;
  finished: boolean;
  sendDate: boolean;
  shouldKeepAlive: boolean;
  chunkedEncoding: boolean;
  useChunkedEncodingByDefault: boolean;
  strictContentLength: boolean;
  readonly writableEnded: boolean;
  readonly writableFinished: boolean;
  readonly writableNeedDrain: boolean;
  readonly writableObjectMode: boolean;
  readonly writableLength: number;
  readonly writableHighWaterMark: number;
  readonly writableCorked: number;
  readonly errored: Error | null;
  readonly closed: boolean;
  socket: any;
  connection: any;
  setHeader(name: string, value: HeaderValue): this;
  setHeaders(headers: Headers | Map<string, HeaderValue>): this;
  appendHeader(name: string, value: string | readonly string[]): this;
  getHeader(name: string): HeaderValue | undefined;
  getHeaderNames(): string[];
  getRawHeaderNames(): string[];
  getHeaders(): Record<string, HeaderValue>;
  hasHeader(name: string): boolean;
  removeHeader(name: string): void;
  addTrailers(headers: Record<string, string> | ReadonlyArray<[string, string]>): void;
  flushHeaders(): void;
  write(chunk: string | Uint8Array, encoding?: BufferEncoding | Done | null, callback?: Done): boolean;
  end(chunk?: string | Uint8Array | (() => void) | null, encoding?: BufferEncoding | (() => void) | null, callback?: () => void): this;
  setTimeout(ms: number, handler?: () => void): this;
  destroy(error?: Error): this;
  cork(): void;
  uncork(): void;
  _header: string | null;
  _implicitHeader(): void;
}

// the headers by name in lower case: the name as it was given, and the value
type HeaderMap = Map<string, [name: string, value: HeaderValue]>;
const kHeaders = Symbol("kOutHeaders");
const kSocket = Symbol("kSocket");
const kCorked = Symbol("corked");
const kNeedDrain = Symbol("kNeedDrain");
const kErrored = Symbol("errored");
const kBytesWritten = Symbol("kBytesWritten");
const kHighWaterMark = Symbol("kHighWaterMark");
const kRejectBody = Symbol("kRejectNonStandardBodyWrites");
const kUniqueHeaders = Symbol("kUniqueHeaders");

const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const INVALID_VALUE = /[^\t\x20-\x7e\x80-\xff]/;
const CLOSE = /(?:^|\W)close(?:$|\W)/i;
const CHUNKED = /(?:^|\W)chunked(?:$|\W)/i;

export function _checkIsHttpToken(value: string): boolean {
  return TOKEN.test(value);
}

export function _checkInvalidHeaderChar(value: unknown): boolean {
  return INVALID_VALUE.test(String(value));
}

export function validateHeaderName(name: string, label?: string): void {
  if (typeof name !== "string" || !TOKEN.test(name)) {
    throw nodeError(TypeError, "ERR_INVALID_HTTP_TOKEN", `${label || "Header name"} must be a valid HTTP token ["${name}"]`);
  }
}

export function validateHeaderValue(name: string, value: unknown): void {
  if (value === undefined) {
    throw nodeError(TypeError, "ERR_HTTP_INVALID_HEADER_VALUE", `Invalid value "${value}" for header "${name}"`);
  }
  if (_checkInvalidHeaderChar(value)) throw invalidCharacter("header content", name);
}

export const invalidCharacter = (where: string, name?: string) =>
  nodeError(TypeError, "ERR_INVALID_CHAR", `Invalid character in ${where}${name === undefined ? "" : ` ["${name}"]`}`);

export const headersSentError = (action: string) =>
  nodeError(Error, "ERR_HTTP_HEADERS_SENT", `Cannot ${action} headers after they are sent to the client`);

/** Names whose values go out as one header, as the option `uniqueHeaders` has them. */
export function setUniqueHeaders(message: any, names: unknown): void {
  message[kUniqueHeaders] = Array.isArray(names)
    ? new Set(names.map((name) => (Array.isArray(name) ? name.join("; ") : String(name)).toLowerCase()))
    : null;
}

/** Who stopped writing because there was enough can go on. */
export function drained(message: any): void {
  if (!message[kNeedDrain] || message.finished || message.destroyed) return;
  message[kNeedDrain] = false;
  message.emit("drain");
}

/** The message goes to `delivery` from its first part on. */
function sendHead(message: any, delivery: Delivery): void {
  if (message._headerSent) return;
  message._headerSent = true;
  delivery.head();
}

/** What went out above the body, as names and values in turn. */
export function sentLines(message: { _header: string | null }): string[] {
  return namesAndValues((message._header ?? "").split("\r\n").slice(1));
}

/** Those that came after the body. */
export function sentTrailers(message: any): string[] {
  return message.chunkedEncoding && message._trailer ? namesAndValues(message._trailer.split("\r\n")) : [];
}

function namesAndValues(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) out.push(line.slice(0, colon), line.slice(colon + 2));
  }
  return out;
}

/** The same by name: each one text, apart from the cookies to set. */
export function sentHeaders(lines: readonly string[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (let i = 0; i < lines.length; i += 2) {
    const key = lines[i].toLowerCase();
    const value = lines[i + 1];
    if (key === "set-cookie") ((out[key] ??= []) as string[]).push(value);
    else out[key] = key in out ? `${out[key]}${key === "cookie" ? "; " : ", "}${value}` : value;
  }
  return out;
}

export const OutgoingMessage = function OutgoingMessage(
  this: any,
  options?: { highWaterMark?: number; rejectNonStandardBodyWrites?: boolean },
) {
  if (!this) return;
  (Stream as any).call(this);
  this.outputData = [];
  this.outputSize = 0;
  this.writable = true;
  this.destroyed = false;
  this._last = false;
  this.chunkedEncoding = false;
  this.shouldKeepAlive = true;
  this.maxRequestsOnConnectionReached = false;
  this._defaultKeepAlive = true;
  this.useChunkedEncodingByDefault = true;
  this.sendDate = false;
  this._removedConnection = false;
  this._removedContLen = false;
  this._removedTE = false;
  this.strictContentLength = false;
  this[kBytesWritten] = 0;
  this._contentLength = null;
  this._hasBody = true;
  this._trailer = "";
  this[kNeedDrain] = false;
  this.finished = false;
  this._headerSent = false;
  this[kCorked] = 0;
  this._closed = false;
  this[kSocket] = null;
  this._header = null;
  this[kHeaders] = new Map();
  this._keepAliveTimeout = 0;
  this[kErrored] = null;
  this[kHighWaterMark] = options?.highWaterMark ?? 65536;
  this[kRejectBody] = options?.rejectNonStandardBodyWrites ?? false;
} as unknown as {
  new (options?: { highWaterMark?: number; rejectNonStandardBodyWrites?: boolean }): OutgoingMessage;
  (this: any, options?: { highWaterMark?: number; rejectNonStandardBodyWrites?: boolean }): void;
  prototype: any;
};

Object.setPrototypeOf(OutgoingMessage.prototype, Stream.prototype);
Object.setPrototypeOf(OutgoingMessage, Stream);

const proto = OutgoingMessage.prototype;

const getters: Record<string, (this: any) => unknown> = {
  headersSent() {
    return !!this._header;
  },
  errored() {
    return this[kErrored];
  },
  closed() {
    return this._closed;
  },
  writableEnded() {
    return this.finished;
  },
  writableFinished() {
    return this.finished && this.outputSize === 0 && (!this[kSocket] || !this[kSocket].writableLength);
  },
  writableNeedDrain() {
    return !this.destroyed && !this.finished && this[kNeedDrain];
  },
  writableObjectMode() {
    return false;
  },
  writableLength() {
    return this.outputSize + (this[kSocket]?.writableLength || 0);
  },
  writableHighWaterMark() {
    return this[kSocket]?.writableHighWaterMark ?? this[kHighWaterMark];
  },
  writableCorked() {
    return this[kCorked];
  },
};
for (const name of Object.keys(getters)) {
  Object.defineProperty(proto, name, { get: getters[name], configurable: true, enumerable: name === "headersSent" });
}

for (const name of ["socket", "connection"]) {
  Object.defineProperty(proto, name, {
    get(this: any) {
      return this[kSocket];
    },
    set(this: any, socket: unknown) {
      this[kSocket] = socket;
    },
    configurable: true,
  });
}

// (deprecated, and still read by old packages)
Object.defineProperty(proto, "_headers", {
  get(this: any) {
    return this.getHeaders();
  },
  set(this: any, headers: Record<string, HeaderValue> | null) {
    this[kHeaders] = new Map(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), [name, value]]));
  },
});
Object.defineProperty(proto, "_headerNames", {
  get(this: any) {
    const names: Record<string, string> = Object.create(null);
    for (const [key, [name]] of this[kHeaders] as HeaderMap) names[key] = name;
    return names;
  },
  set(this: any, names: Record<string, string> | null) {
    for (const [key, name] of Object.entries(names ?? {})) {
      const entry = (this[kHeaders] as HeaderMap).get(key);
      if (entry) entry[0] = name;
    }
  },
});

proto._renderHeaders = function _renderHeaders(): Record<string, HeaderValue> {
  if (this._header) throw headersSentError("render");
  return Object.fromEntries((this[kHeaders] as HeaderMap).values());
};

proto.setHeader = function setHeader(name: string, value: HeaderValue): OutgoingMessage {
  if (this._header) throw headersSentError("set");
  validateHeaderName(name);
  validateHeaderValue(name, value);
  this[kHeaders].set(name.toLowerCase(), [name, value]);
  return this;
};

proto.setHeaders = function setHeaders(headers: Headers | Map<string, HeaderValue>): OutgoingMessage {
  if (this._header) throw headersSentError("set");
  if (!headers || Array.isArray(headers) || typeof (headers as Map<string, HeaderValue>).keys !== "function" || typeof headers.get !== "function") {
    throw invalidArgType("headers", "an instance of Headers or Map", headers);
  }
  // (a Headers object gives each cookie on its own)
  const cookies: string[] = [];
  for (const [name, value] of headers as Iterable<[string, HeaderValue]>) {
    if (name === "set-cookie") cookies.push(...(Array.isArray(value) ? value : [value as string]));
    else this.setHeader(name, value);
  }
  if (cookies.length > 0) this.setHeader("set-cookie", cookies);
  return this;
};

proto.appendHeader = function appendHeader(name: string, value: string | readonly string[]): OutgoingMessage {
  if (this._header) throw headersSentError("append");
  validateHeaderName(name);
  validateHeaderValue(name, value);
  const entry = this[kHeaders].get(name.toLowerCase());
  if (!entry) return this.setHeader(name, value);
  entry[1] = (Array.isArray(entry[1]) ? entry[1] : [entry[1]]).concat(value);
  return this;
};

proto.getHeader = function getHeader(name: string): HeaderValue | undefined {
  requireString(name, "name");
  return this[kHeaders].get(name.toLowerCase())?.[1];
};

proto.getHeaderNames = function getHeaderNames(): string[] {
  return [...this[kHeaders].keys()];
};

proto.getRawHeaderNames = function getRawHeaderNames(): string[] {
  return Array.from((this[kHeaders] as HeaderMap).values(), ([name]) => name);
};

proto.getHeaders = function getHeaders(): Record<string, HeaderValue> {
  const out: Record<string, HeaderValue> = Object.create(null);
  for (const [key, [, value]] of this[kHeaders] as HeaderMap) out[key] = value;
  return out;
};

proto.hasHeader = function hasHeader(name: string): boolean {
  requireString(name, "name");
  return this[kHeaders].has(name.toLowerCase());
};

proto.removeHeader = function removeHeader(name: string): void {
  requireString(name, "name");
  if (this._header) throw headersSentError("remove");
  const key = name.toLowerCase();
  if (key === "connection") this._removedConnection = true;
  else if (key === "content-length") this._removedContLen = true;
  else if (key === "transfer-encoding") this._removedTE = true;
  else if (key === "date") this.sendDate = false;
  this[kHeaders].delete(key);
};

/**
 * Names and values, from an object, a flat list or a list of pairs. What an
 * object has comes instead of an earlier header, a list can repeat a name.
 */
export function mergeHeaders(message: any, headers: unknown): void {
  if (!Array.isArray(headers)) {
    for (const [name, value] of Object.entries((headers ?? {}) as Record<string, HeaderValue>)) if (name) message.setHeader(name, value);
    return;
  }
  const flat: any[] = Array.isArray(headers[0]) ? headers.flatMap(([name, value]) => [name, value]) : headers;
  if (flat.length % 2 !== 0) throw invalidArgValue("headers", headers);
  for (let i = 0; i < flat.length; i += 2) message[kHeaders].delete(String(flat[i]).toLowerCase());
  for (let i = 0; i < flat.length; i += 2) if (flat[i]) message.appendHeader(flat[i], flat[i + 1]);
}

/** Settles the headers: from here on they are text, and can't be changed. */
proto._storeHeader = function _storeHeader(firstLine: string, headers?: unknown): void {
  if (headers) mergeHeaders(this, headers);
  let text = firstLine;
  const given: Record<string, boolean> = {};
  const add = (name: string, value: unknown) => {
    text += `${name}: ${value}\r\n`;
    const key = name.toLowerCase();
    given[key] = true;
    if (key === "connection") {
      this._removedConnection = false;
      if (CLOSE.test(String(value))) this._last = true;
      else this.shouldKeepAlive = true;
    } else if (key === "transfer-encoding") {
      this._removedTE = false;
      if (CHUNKED.test(String(value))) this.chunkedEncoding = true;
    } else if (key === "content-length") {
      this._contentLength = Number(value);
      this._removedContLen = false;
    }
  };
  for (const [key, [name, value]] of this[kHeaders] as HeaderMap) {
    if (!Array.isArray(value)) add(name, value);
    else if ((value.length > 1 && key === "cookie") || this[kUniqueHeaders]?.has(key)) add(name, value.join("; "));
    else for (const item of value) add(name, item);
  }

  if (this.sendDate && !given.date) text += `Date: ${new Date().toUTCString()}\r\n`;

  if (this.chunkedEncoding && (this.statusCode === 204 || this.statusCode === 304)) {
    this.chunkedEncoding = false;
    this.shouldKeepAlive = false;
  }

  if (this._removedConnection) {
    this._last = !this.shouldKeepAlive;
  } else if (!given.connection) {
    if (this.shouldKeepAlive && (given["content-length"] || this.useChunkedEncodingByDefault || this.agent)) {
      text += "Connection: keep-alive\r\n";
      if (this._keepAliveTimeout && this._defaultKeepAlive) text += `Keep-Alive: timeout=${Math.floor(this._keepAliveTimeout / 1000)}\r\n`;
    } else {
      this._last = true;
      text += "Connection: close\r\n";
    }
  }

  if (!given["content-length"] && !given["transfer-encoding"]) {
    if (!this._hasBody) {
      this.chunkedEncoding = false;
    } else if (!this.useChunkedEncodingByDefault) {
      this._last = true;
    } else if (!given.trailer && !this._removedContLen && typeof this._contentLength === "number") {
      text += `Content-Length: ${this._contentLength}\r\n`;
    } else if (!this._removedTE) {
      text += "Transfer-Encoding: chunked\r\n";
      this.chunkedEncoding = true;
    } else {
      this._last = true;
    }
  }

  if (!this.chunkedEncoding && given.trailer) {
    throw nodeError(Error, "ERR_HTTP_TRAILER_INVALID", "Trailers are invalid with this transfer encoding");
  }
  this._header = `${text}\r\n`;
  this._headerSent = false;
};

proto._implicitHeader = function _implicitHeader(): void {
  throw nodeError(Error, "ERR_METHOD_NOT_IMPLEMENTED", "The _implicitHeader() method is not implemented");
};

proto.flushHeaders = function flushHeaders(): void {
  if (!this._header) this._implicitHeader();
  const delivery: Delivery | undefined = this[kDelivery];
  if (delivery) sendHead(this, delivery);
  else this._send("");
};

// (checked, but not received on the other side: there is no place for them in a fetch or a Response)
proto.addTrailers = function addTrailers(headers: Record<string, string> | ReadonlyArray<[string, string]>): void {
  this._trailer = "";
  for (const [name, value] of Array.isArray(headers) ? headers : Object.entries(headers)) {
    validateHeaderName(name, "Trailer name");
    for (const item of Array.isArray(value) ? value : [value]) {
      if (_checkInvalidHeaderChar(item)) throw invalidCharacter("trailer content", name);
      this._trailer += `${name}: ${item}\r\n`;
    }
  }
};

const byteLength = (chunk: string | Uint8Array, encoding?: string | null): number =>
  typeof chunk === "string" ? Buffer.byteLength(chunk, encoding as BufferEncoding) : chunk.byteLength;

const nothing = (): void => {};

/** Whether the length promised in the header has to be that of the body. */
const countsBytes = (message: any): boolean =>
  message.strictContentLength && message._contentLength != null && message._hasBody && !message._removedContLen &&
  !message.chunkedEncoding && !message.hasHeader("transfer-encoding");

const lengthMismatch = (body: number, promised: number) =>
  nodeError(Error, "ERR_HTTP_CONTENT_LENGTH_MISMATCH",
    `Response body's content-length of ${body} byte(s) does not match the content-length of ${promised} byte(s) set in header`);

const writeAfterEnd = () => nodeError(Error, "ERR_STREAM_WRITE_AFTER_END", "write after end");

function failLater(message: any, error: Error, callback: Done): void {
  queueMicrotask(() => {
    callback(error);
    if (typeof message.emit === "function" && !message.destroyed) message.emit("error", error);
  });
}

function writeChunk(message: any, chunk: any, encoding: string | null | undefined, callback: Done | null | undefined, last: boolean): boolean {
  const done = typeof callback === "function" ? callback : nothing;
  if (chunk === null) throw nodeError(TypeError, "ERR_STREAM_NULL_VALUES", "May not write null values to stream");
  if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
    throw invalidArgType("chunk", "of type string or an instance of Buffer or Uint8Array", chunk);
  }
  if (message.finished) {
    failLater(message, writeAfterEnd(), done);
    return false;
  }
  if (message.destroyed) {
    queueMicrotask(() => done(nodeError(Error, "ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed")));
    return false;
  }

  if (message.strictContentLength) {
    const total = message[kBytesWritten] + byteLength(chunk, encoding);
    if (countsBytes(message) && (last ? total !== message._contentLength : total > message._contentLength)) {
      throw lengthMismatch(total, message._contentLength);
    }
    message[kBytesWritten] = total;
  }

  if (!message._header) {
    if (last) message._contentLength = byteLength(chunk, encoding);
    message._implicitHeader();
  }

  if (!message._hasBody) {
    if (message[kRejectBody]) {
      throw nodeError(Error, "ERR_HTTP_BODY_NOT_ALLOWED", "Adding content for this request method or response status is not allowed.");
    }
    queueMicrotask(() => done());
    return true;
  }

  const delivery: Delivery | undefined = message[kDelivery];
  if (delivery) {
    // (a copy: the program may use its buffer again)
    sendHead(message, delivery);
    const more = chunk.length === 0 || delivery.body(Buffer.from(chunk as string, encoding as BufferEncoding));
    queueMicrotask(() => done());
    return more;
  }
  if (!message.chunkedEncoding || chunk.length === 0) return message._send(chunk, encoding, done);
  message._send(`${byteLength(chunk, encoding).toString(16)}\r\n`, "latin1", null);
  message._send(chunk, encoding, null);
  return message._send("\r\n", "latin1", done);
}

proto.write = function write(chunk: string | Uint8Array, encoding?: string | Done | null, callback?: Done): boolean {
  if (typeof encoding === "function") {
    callback = encoding;
    encoding = null;
  }
  const more = writeChunk(this, chunk, encoding, callback, false);
  if (!more) this[kNeedDrain] = true;
  return more;
};

proto.end = function end(chunk?: any, encoding?: any, callback?: any): OutgoingMessage {
  if (typeof chunk === "function") {
    callback = chunk;
    chunk = null;
    encoding = null;
  } else if (typeof encoding === "function") {
    callback = encoding;
    encoding = null;
  }

  if (chunk) {
    if (this.finished) {
      if (!this.destroyed) failLater(this, writeAfterEnd(), typeof callback === "function" ? callback : nothing);
      return this;
    }
    writeChunk(this, chunk, encoding, null, true);
  } else if (this.finished) {
    if (typeof callback === "function") {
      if (this.writableFinished) callback(nodeError(Error, "ERR_STREAM_ALREADY_FINISHED", "Cannot call end after a stream was finished"));
      else this.on("finish", callback);
    }
    return this;
  } else if (!this._header) {
    this._contentLength = 0;
    this._implicitHeader();
  }

  if (typeof callback === "function") this.once("finish", callback);
  if (countsBytes(this) && this[kBytesWritten] !== this._contentLength) {
    throw lengthMismatch(this[kBytesWritten], this._contentLength);
  }

  const finish = () => this.emit("finish");
  const delivery: Delivery | undefined = this[kDelivery];
  if (delivery) {
    sendHead(this, delivery);
  } else if (this._hasBody && this.chunkedEncoding) {
    this._send(`0\r\n${this._trailer}\r\n`, "latin1", finish);
  } else if (!this._headerSent || this.writableLength || chunk) {
    this._send("", "latin1", finish);
  } else {
    queueMicrotask(finish);
  }

  this[kCorked] = 1;
  this.uncork();
  this.finished = true;
  if (delivery) {
    delivery.end(finish);
    if (this[kSocket]) this._finish();
  } else if (this.outputData.length === 0 && this[kSocket]?._httpMessage === this) {
    this._finish();
  }
  return this;
};

proto._finish = function _finish(): void {
  this.emit("prefinish");
};

proto.cork = function cork(): void {
  this[kCorked]++;
  this[kSocket]?.cork?.();
};

proto.uncork = function uncork(): void {
  this[kCorked]--;
  this[kSocket]?.uncork?.();
};

proto.setTimeout = function setTimeout(ms: number, handler?: () => void): OutgoingMessage {
  if (handler) this.on("timeout", handler);
  if (this[kSocket]) this[kSocket].setTimeout(ms);
  else this.once("socket", (socket: any) => socket.setTimeout(ms));
  return this;
};

proto.destroy = function destroy(error?: Error): OutgoingMessage {
  if (this.destroyed) return this;
  this.destroyed = true;
  this[kErrored] = error;
  if (this[kSocket]) this[kSocket].destroy(error);
  else this.once("socket", (socket: any) => socket.destroy(error));
  return this;
};

/** To the socket, or kept until there is one. The header goes along with the first part. */
proto._send = function _send(data: string | Uint8Array, encoding?: string | null, callback?: Done | null): boolean {
  if (!this._headerSent && this._header !== null) {
    if (typeof data === "string" && (!encoding || encoding === "utf8" || encoding === "latin1")) {
      data = this._header + data;
    } else {
      this.outputData.unshift({ data: this._header, encoding: "latin1", callback: null });
      this.outputSize += this._header.length;
    }
    this._headerSent = true;
  }
  return this._writeRaw(data, encoding, callback);
};

proto._writeRaw = function _writeRaw(data: string | Uint8Array, encoding?: any, callback?: Done | null): boolean {
  const socket = this[kSocket];
  if (socket?.destroyed) return false;
  if (typeof encoding === "function") {
    callback = encoding;
    encoding = null;
  }
  if (socket && socket._httpMessage === this && socket.writable) {
    if (this.outputData.length > 0) this._flushOutput(socket);
    return socket.write(data, encoding, callback);
  }
  this.outputData.push({ data, encoding, callback });
  this.outputSize += data.length;
  return this.outputSize < this[kHighWaterMark];
};

/** There is a socket now: sends what was kept. */
proto._flush = function _flush(): void {
  const socket = this[kSocket];
  if (!socket?.writable) return;
  const more = this._flushOutput(socket);
  if (this.finished) {
    this._finish();
  } else if (more && this[kNeedDrain]) {
    this[kNeedDrain] = false;
    this.emit("drain");
  }
};

proto._flushOutput = function _flushOutput(socket: any): boolean | undefined {
  const { outputData } = this;
  if (outputData.length === 0) return undefined;
  this.outputData = [];
  this.outputSize = 0;
  let more: boolean | undefined;
  for (const { data, encoding, callback } of outputData) more = socket.write(data, encoding, callback);
  return more;
};

proto.pipe = function pipe(): void {
  // (only ever written to)
  this.emit("error", nodeError(Error, "ERR_STREAM_CANNOT_PIPE", "Cannot pipe, not readable"));
};

proto[Symbol.for("nodejs.rejection")] = function (error: Error): void {
  this.destroy(error);
};
