// http.OutgoingMessage: the headers of a message that is still to be sent.
// ServerResponse and ClientRequest are made from it, as in Node.

import { invalidArgType, nodeError, requireString } from "../helpers/argument-errors.js";
import { Writable } from "./stream.js";

export type HeaderValue = string | number | readonly string[];

export interface OutgoingMessage extends Writable {
  headersSent: boolean;
  finished: boolean;
  sendDate: boolean;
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
  _implicitHeader(): void;
}

const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const INVALID_VALUE = /[^\t\x20-\x7e\x80-\xff]/;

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

const invalidCharacter = (where: string, name: string) =>
  nodeError(TypeError, "ERR_INVALID_CHAR", `Invalid character in ${where} ["${name}"]`);

function requireUnsent(message: { headersSent: boolean }, action: string): void {
  if (message.headersSent) {
    throw nodeError(Error, "ERR_HTTP_HEADERS_SENT", `Cannot ${action} headers after they are sent to the client`);
  }
}

/** The headers as they go out: each one text, apart from the cookies to set. */
export function sentHeaders(message: any): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, [, value]] of message._hdrs as Map<string, [string, HeaderValue]>) {
    if (!Array.isArray(value)) out[key] = String(value);
    else if (key === "set-cookie") out[key] = value.map(String);
    else out[key] = value.join(key === "cookie" ? "; " : ", ");
  }
  return out;
}

export const OutgoingMessage = function OutgoingMessage(this: any, options?: { highWaterMark?: number }) {
  if (!this) return;
  Writable.call(this, options);
  // by name in lower case: the name as it was given, and the value
  this._hdrs = new Map();
  this.headersSent = false;
  this.finished = false;
  this.sendDate = false;
  this.shouldKeepAlive = true;
  this.chunkedEncoding = false;
  this.useChunkedEncodingByDefault = true;
} as unknown as {
  new (options?: { highWaterMark?: number }): OutgoingMessage;
  (this: any, options?: { highWaterMark?: number }): void;
  prototype: any;
};

Object.setPrototypeOf(OutgoingMessage.prototype, Writable.prototype);
Object.setPrototypeOf(OutgoingMessage, Writable);

const proto = OutgoingMessage.prototype;

proto.setHeader = function setHeader(name: string, value: HeaderValue): OutgoingMessage {
  requireUnsent(this, "set");
  validateHeaderName(name);
  validateHeaderValue(name, value);
  this._hdrs.set(name.toLowerCase(), [name, value]);
  return this;
};

proto.setHeaders = function setHeaders(headers: Headers | Map<string, HeaderValue>): OutgoingMessage {
  requireUnsent(this, "set");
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
  requireUnsent(this, "append");
  validateHeaderName(name);
  validateHeaderValue(name, value);
  const entry = this._hdrs.get(name.toLowerCase());
  if (!entry) return this.setHeader(name, value);
  entry[1] = (Array.isArray(entry[1]) ? entry[1] : [entry[1]]).concat(value);
  return this;
};

proto.getHeader = function getHeader(name: string): HeaderValue | undefined {
  requireString(name, "name");
  return this._hdrs.get(name.toLowerCase())?.[1];
};

proto.getHeaderNames = function getHeaderNames(): string[] {
  return [...this._hdrs.keys()];
};

proto.getRawHeaderNames = function getRawHeaderNames(): string[] {
  return Array.from(this._hdrs.values() as Iterable<[string, HeaderValue]>, ([name]) => name);
};

proto.getHeaders = function getHeaders(): Record<string, HeaderValue> {
  const out: Record<string, HeaderValue> = Object.create(null);
  for (const [key, [, value]] of this._hdrs) out[key] = value;
  return out;
};

proto.hasHeader = function hasHeader(name: string): boolean {
  requireString(name, "name");
  return this._hdrs.has(name.toLowerCase());
};

proto.removeHeader = function removeHeader(name: string): void {
  requireString(name, "name");
  requireUnsent(this, "remove");
  const key = name.toLowerCase();
  if (key === "date") this.sendDate = false;
  this._hdrs.delete(key);
};

// (checked, but not sent: there is no place for them in a fetch or a Response)
proto.addTrailers = function addTrailers(headers: Record<string, string> | ReadonlyArray<[string, string]>): void {
  for (const [name, value] of Array.isArray(headers) ? headers : Object.entries(headers)) {
    validateHeaderName(name, "Trailer name");
    if (_checkInvalidHeaderChar(value)) throw invalidCharacter("trailer content", name);
  }
};

proto.flushHeaders = function flushHeaders(): void {
  if (!this.headersSent) this._implicitHeader();
};

proto._implicitHeader = function _implicitHeader(): void {
  throw nodeError(Error, "ERR_METHOD_NOT_IMPLEMENTED", "The _implicitHeader() method is not implemented");
};

proto.write = function write(...args: unknown[]): boolean {
  if (!this.headersSent) this._implicitHeader();
  return Writable.prototype.write.apply(this, args);
};

proto.end = function end(...args: unknown[]): OutgoingMessage {
  if (!this.headersSent) this._implicitHeader();
  this.finished = true;
  return Writable.prototype.end.apply(this, args);
};
