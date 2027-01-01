// http.ServerResponse. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { STATUS_CODES } from "../constants/http.js";
import { nodeError, requireObject } from "../helpers/argument-errors.js";
import { Buffer } from "./buffer.js";
import type { IncomingMessage } from "./http-incoming.js";
import type { TcpSocket } from "./net.js";
import {
  _checkInvalidHeaderChar,
  headersSentError,
  invalidCharacter,
  kDelivery,
  mergeHeaders,
  OutgoingMessage,
  type Delivery,
} from "./outgoing-message.js";

type Headers = Record<string, string | string[] | number | undefined> | readonly (string | string[] | number)[];
type Done = (error?: Error | null) => void;

/** As of a response that is answered to somebody in this browser. */
export interface ResponseDelivery extends Delivery {
  /** A status that comes before the real one: 100, 102, 103. */
  information(status: number, message: string, lines: string[]): void;
}

export interface ServerResponse extends OutgoingMessage {
  statusCode: number;
  statusMessage: string;
  req: IncomingMessage;
  assignSocket(socket: TcpSocket): void;
  detachSocket(socket: TcpSocket): void;
  writeContinue(cb?: Done): void;
  writeProcessing(cb?: Done): void;
  writeEarlyHints(hints: Record<string, string | string[]>, cb?: Done): void;
  writeHead(code: number, message?: string, headers?: Headers): this;
  writeHead(code: number, headers?: Headers): this;
  writeHeader(code: number, message?: string | Headers, headers?: Headers): this;
  send(payload: string | Uint8Array | object): this;
  json(value: unknown): this;
  status(code: number): this;
  redirect(target: string | number, location?: string): void;
}

export interface ServerResponseConstructor {
  new (incoming: IncomingMessage, options?: { highWaterMark?: number; rejectNonStandardBodyWrites?: boolean }): ServerResponse;
  (this: any, incoming: IncomingMessage, options?: object): void;
  prototype: any;
}

export const ServerResponse = function ServerResponse(this: any, incoming: any, options?: any) {
  if (!this) return;
  OutgoingMessage.call(this, options);
  if (incoming.method === "HEAD") this._hasBody = false;
  this.req = incoming;
  this.sendDate = true;
  this._sent100 = false;
  this._expect_continue = false;
  if (incoming.httpVersionMajor < 1 || incoming.httpVersionMinor < 1) {
    this.useChunkedEncodingByDefault = /(?:^|\W)chunked(?:$|\W)/i.test(incoming.headers.te);
    this.shouldKeepAlive = false;
  }
} as unknown as ServerResponseConstructor;

Object.setPrototypeOf(ServerResponse.prototype, OutgoingMessage.prototype);
Object.setPrototypeOf(ServerResponse, OutgoingMessage);

const proto = ServerResponse.prototype;

proto.statusCode = 200;
proto.statusMessage = undefined;

/** The end of a response, whether it was sent or not. */
export function responseClosed(response: any): void {
  if (response._closed) return;
  response.destroyed = true;
  response._closed = true;
  response.emit("close");
}

function onSocketClose(this: any): void {
  if (this._httpMessage) responseClosed(this._httpMessage);
}

proto.assignSocket = function assignSocket(socket: any): void {
  if (socket._httpMessage) throw nodeError(Error, "ERR_HTTP_SOCKET_ASSIGNED", "ServerResponse has an already assigned socket");
  socket._httpMessage = this;
  socket.on("close", onSocketClose);
  this.socket = socket;
  this.emit("socket", socket);
  this._flush();
};

proto.detachSocket = function detachSocket(socket: any): void {
  socket.removeListener("close", onSocketClose);
  socket._httpMessage = null;
  this.socket = null;
};

function inform(response: any, status: number, lines: string[], callback?: Done): void {
  const delivery: ResponseDelivery | undefined = response[kDelivery];
  const message = STATUS_CODES[status];
  if (delivery) {
    delivery.information(status, message, lines);
    if (callback) queueMicrotask(() => callback());
    return;
  }
  let text = `HTTP/1.1 ${status} ${message}\r\n`;
  for (let i = 0; i < lines.length; i += 2) text += `${lines[i]}: ${lines[i + 1]}\r\n`;
  response._writeRaw(`${text}\r\n`, "latin1", callback);
}

proto.writeContinue = function writeContinue(callback?: Done): void {
  inform(this, 100, [], callback);
  this._sent100 = true;
};

proto.writeProcessing = function writeProcessing(callback?: Done): void {
  inform(this, 102, [], callback);
};

const LINK = /^(?:<[^>]*>)(?:\s*;\s*[^;"\s]+(?:=(")?[^;"\s]*\1)?)*$/;

proto.writeEarlyHints = function writeEarlyHints(hints: Record<string, string | string[]>, callback?: Done): void {
  requireObject(hints, "hints");
  const { link } = hints as Record<string, string | string[]>;
  if (link === null || link === undefined) return;
  const links = Array.isArray(link) ? link : [link];
  for (const item of links) {
    if (typeof item !== "string" || !LINK.test(item)) {
      throw nodeError(TypeError, "ERR_INVALID_ARG_VALUE",
        `The argument 'hints' must be an array or string of format "</styles.css>; rel=preload; as=style". Received '${item}'`);
    }
  }
  if (links.length === 0) return;
  const lines = ["Link", links.join(", ")];
  for (const name of Object.keys(hints)) if (name !== "link") lines.push(name, String(hints[name]));
  inform(this, 103, lines, callback);
};

proto._implicitHeader = function _implicitHeader(): void {
  this.writeHead(this.statusCode);
};

proto.writeHead = function writeHead(code: number, message?: string | Headers, headers?: Headers): ServerResponse {
  if (this._header) throw headersSentError("write");
  const status = code | 0;
  if (status < 100 || status > 999) {
    throw nodeError(RangeError, "ERR_HTTP_INVALID_STATUS_CODE", `Invalid status code: ${code}`);
  }
  if (typeof message === "string") {
    this.statusMessage = message;
  } else {
    this.statusMessage ||= STATUS_CODES[status] || "unknown";
    headers ??= message;
  }
  this.statusCode = status;
  if (headers) mergeHeaders(this, headers);
  if (_checkInvalidHeaderChar(this.statusMessage)) throw invalidCharacter("statusMessage");

  // (these never have a body)
  if (status === 204 || status === 304 || status <= 199) this._hasBody = false;
  if (this._expect_continue && !this._sent100) this.shouldKeepAlive = false;
  this._storeHeader(`HTTP/1.1 ${status} ${this.statusMessage}\r\n`);
  return this;
};

proto.writeHeader = proto.writeHead;

// Not of Node: Nodepod has had these for handlers written as for Express. They
// don't show up when a program goes through the methods.
const extras: Record<string, (this: ServerResponse, ...args: any[]) => unknown> = {
  send(payload: string | Uint8Array | object) {
    const isText = typeof payload === "string";
    if (!isText && !(payload instanceof Uint8Array)) return this.json(payload);
    if (!this.hasHeader("Content-Type")) this.setHeader("Content-Type", "text/html");
    return this.end(isText ? payload : Buffer.from(payload as Uint8Array));
  },
  json(value: unknown) {
    this.setHeader("Content-Type", "application/json");
    return this.end(JSON.stringify(value));
  },
  status(code: number) {
    this.statusCode = code;
    return this;
  },
  redirect(target: string | number, location?: string) {
    this.statusCode = typeof target === "number" ? target : 302;
    this.setHeader("Location", typeof target === "number" ? location! : target);
    this.end();
  },
};
for (const [name, value] of Object.entries(extras)) {
  Object.defineProperty(proto, name, { value, writable: true, configurable: true, enumerable: false });
}
