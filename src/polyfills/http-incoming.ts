// http.IncomingMessage: a request to a server, or the response to a client.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import type { TcpSocket } from "./net.js";
import { Readable } from "./stream.js";

type Headers = Record<string, string | string[] | undefined>;

export interface IncomingMessage extends Readable {
  httpVersion: string;
  httpVersionMajor: number;
  httpVersionMinor: number;
  complete: boolean;
  headers: Headers;
  headersDistinct: Record<string, string[]>;
  rawHeaders: string[];
  trailers: Record<string, string | undefined>;
  trailersDistinct: Record<string, string[]>;
  rawTrailers: string[];
  joinDuplicateHeaders: boolean;
  upgrade: boolean | null;
  method?: string;
  url?: string;
  statusCode?: number;
  statusMessage?: string;
  aborted: boolean;
  socket: TcpSocket;
  connection: TcpSocket;
  client: TcpSocket;
  setTimeout(ms: number, handler?: () => void): this;
  _addHeaderLines(lines: string[], count?: number): void;
  _addHeaderLine(name: string, value: string, into: Headers): void;
  _dump(): void;
}

export interface IncomingMessageConstructor {
  new (sock?: TcpSocket): IncomingMessage;
  (this: any, sock?: TcpSocket): void;
  prototype: any;
}

const kHeaders = Symbol("kHeaders");
const kHeadersDistinct = Symbol("kHeadersDistinct");
const kTrailers = Symbol("kTrailers");
const kTrailersDistinct = Symbol("kTrailersDistinct");

// of these the first one counts; other names have their values joined
const ONCE = new Set([
  "age", "authorization", "content-length", "content-type", "etag", "expires", "from", "host", "if-modified-since",
  "if-unmodified-since", "last-modified", "location", "max-forwards", "proxy-authorization", "referer", "retry-after",
  "server", "user-agent",
]);

export const IncomingMessage = function IncomingMessage(this: any, socket?: TcpSocket) {
  if (!this) return;
  Readable.call(this, socket && { highWaterMark: socket.readableHighWaterMark });
  this.socket = socket;
  this.httpVersionMajor = null;
  this.httpVersionMinor = null;
  this.httpVersion = null;
  this.complete = false;
  this[kHeaders] = null;
  this[kHeadersDistinct] = null;
  this.rawHeaders = [];
  this[kTrailers] = null;
  this[kTrailersDistinct] = null;
  this.rawTrailers = [];
  this.joinDuplicateHeaders = false;
  this.aborted = false;
  this.upgrade = null;
  this.url = "";
  this.method = null;
  this.statusCode = null;
  this.statusMessage = null;
  this.client = socket;
  this._consuming = false;
  this._dumped = false;
} as unknown as IncomingMessageConstructor;

Object.setPrototypeOf(IncomingMessage.prototype, Readable.prototype);
Object.setPrototypeOf(IncomingMessage, Readable);

const proto = IncomingMessage.prototype;

Object.defineProperty(proto, "connection", {
  get(this: any) {
    return this.socket;
  },
  set(this: any, socket: TcpSocket) {
    this.socket = socket;
  },
});

/** An object made from the lines of `raw` the first time somebody asks for it. */
function madeFrom(name: string, key: symbol, raw: "rawHeaders" | "rawTrailers", add: "_addHeaderLine" | "_addHeaderLineDistinct"): void {
  Object.defineProperty(proto, name, {
    get(this: any) {
      if (!this[key]) {
        const lines = this[raw];
        const into = (this[key] = {});
        for (let i = 0; i + 1 < lines.length; i += 2) this[add](lines[i], lines[i + 1], into);
      }
      return this[key];
    },
    set(this: any, value: object) {
      this[key] = value;
    },
  });
}
madeFrom("headers", kHeaders, "rawHeaders", "_addHeaderLine");
madeFrom("headersDistinct", kHeadersDistinct, "rawHeaders", "_addHeaderLineDistinct");
madeFrom("trailers", kTrailers, "rawTrailers", "_addHeaderLine");
madeFrom("trailersDistinct", kTrailersDistinct, "rawTrailers", "_addHeaderLineDistinct");

proto.setTimeout = function setTimeout(ms: number, handler?: () => void): IncomingMessage {
  if (handler) this.on("timeout", handler);
  this.socket.setTimeout(ms);
  return this;
};

// (what there is to read is pushed by whoever made the message)
proto._read = function _read(): void {
  this._consuming = true;
};

proto._destroy = function _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
  if (!this.readableEnded || !this.complete) {
    this.aborted = true;
    this.emit("aborted");
  }
  // (an error without a listener is dropped here, and doesn't end the program)
  const done = (reason?: Error | null) => queueMicrotask(() => callback(this.listenerCount("error") > 0 ? reason : undefined));
  const { socket } = this;
  if (this.aborted && socket && !socket.destroyed && typeof socket.destroy === "function") socket.destroy(error ?? undefined);
  done(error);
};

/** Takes the names and values of the headers, or after the body those of the trailers. */
proto._addHeaderLines = function _addHeaderLines(lines: string[], count = lines?.length ?? 0): void {
  if (!lines?.length) return;
  if (this.complete) this.rawTrailers = lines;
  else this.rawHeaders = lines;
  const into = this[this.complete ? kTrailers : kHeaders];
  if (into) for (let i = 0; i < count; i += 2) this._addHeaderLine(lines[i], lines[i + 1], into);
};

proto._addHeaderLine = function _addHeaderLine(name: string, value: string, into: Headers): void {
  const key = name.toLowerCase();
  const old = into[key];
  if (key === "set-cookie") {
    if (old === undefined) into[key] = [value];
    else (old as string[]).push(value);
  } else if (old === undefined) {
    into[key] = value;
  } else if (!ONCE.has(key) || this.joinDuplicateHeaders) {
    into[key] = `${old}${key === "cookie" ? "; " : ", "}${value}`;
  }
};

proto._addHeaderLineDistinct = function _addHeaderLineDistinct(name: string, value: string, into: Record<string, string[]>): void {
  (into[name.toLowerCase()] ??= []).push(value);
};

/** Reads the rest without anybody getting it. */
proto._dump = function _dump(): void {
  if (this._dumped) return;
  this._dumped = true;
  this.removeAllListeners("data");
  this.resume();
};
