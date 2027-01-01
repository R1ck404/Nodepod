// HTTP polyfill: the server, and what the module exports. The messages and the
// client have files of their own, as in Node: http-incoming, outgoing-message,
// http-response, http-client, http-agent.

import { TIMEOUTS } from "../constants/config.js";
import { METHODS, STATUS_CODES } from "../constants/http.js";
import { nodeError, outOfRange, requireBoolean, requireFunction, requireInteger, requireObject } from "../helpers/argument-errors.js";
import { getRegistry } from "../helpers/event-loop.js";
import {
  addServer,
  closeAllServers,
  closeServersByPid,
  dispatchLocalRequest,
  getAllServers,
  getServer,
  getServerOwner,
  isLoopbackHostname,
  kServe,
  removeServer,
  setHttpClientBridge,
  setServerCloseCallback,
  setServerListenCallback,
  type Exchange,
  type HttpClientBridge,
  type Receiver,
} from "../helpers/http-servers.js";
import { decodeFrame, encodeFrame, WS_GUID } from "../helpers/websocket-frames.js";
import { Buffer } from "./buffer.js";
import { kOnFailure } from "./events.js";
import { Agent, globalAgent, type AgentConfig } from "./http-agent.js";
import { ClientRequest, type ConnectionOptions } from "./http-client.js";
import { IncomingMessage } from "./http-incoming.js";
import { responseClosed, ServerResponse, type ResponseDelivery } from "./http-response.js";
import { TcpServer, TcpSocket } from "./net.js";
import {
  drained,
  kDelivery,
  OutgoingMessage,
  sentHeaders,
  sentLines,
  sentTrailers,
  setUniqueHeaders,
  validateHeaderName,
  validateHeaderValue,
} from "./outgoing-message.js";

export {
  Agent,
  ClientRequest,
  closeAllServers,
  closeServersByPid,
  decodeFrame,
  dispatchLocalRequest,
  encodeFrame,
  getAllServers,
  getServer,
  getServerOwner,
  globalAgent,
  IncomingMessage,
  isLoopbackHostname,
  METHODS,
  OutgoingMessage,
  ServerResponse,
  setHttpClientBridge,
  setServerCloseCallback,
  setServerListenCallback,
  STATUS_CODES,
  validateHeaderName,
  validateHeaderValue,
  WS_GUID,
};
export type { AgentConfig, ConnectionOptions, HttpClientBridge };

export type HttpHandler = (
  incoming: IncomingMessage,
  outgoing: ServerResponse,
) => void | Promise<void>;

/** A response with the whole body. */
export interface CompletedResponse {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[]>;
  body: Buffer;
}

// Server

export interface ServerOptions {
  IncomingMessage?: typeof IncomingMessage;
  ServerResponse?: typeof ServerResponse;
  requestTimeout?: number;
  headersTimeout?: number;
  keepAliveTimeout?: number;
  keepAliveTimeoutBuffer?: number;
  connectionsCheckingInterval?: number;
  maxHeaderSize?: number;
  highWaterMark?: number;
  insecureHTTPParser?: boolean;
  requireHostHeader?: boolean;
  joinDuplicateHeaders?: boolean;
  rejectNonStandardBodyWrites?: boolean;
  shouldUpgradeCallback?: (request: IncomingMessage) => boolean;
  uniqueHeaders?: unknown;
  [option: string]: unknown;
}

type HeaderRecord = Record<string, string | string[]>;

export interface Server extends TcpServer {
  maxHeadersCount: number | null;
  timeout: number;
  keepAliveTimeout: number;
  headersTimeout: number;
  requestTimeout: number;
  maxRequestsPerSocket: number | null;
  setTimeout(ms?: number, handler?: () => void): this;
  closeIdleConnections(): void;
  dispatchUpgrade(target: string, headers: Record<string, string>): { req: IncomingMessage; socket: TcpSocket };
  dispatchRequest(method: string, target: string, headers: Record<string, string>, payload?: Buffer | string): Promise<CompletedResponse>;
  [kServe](method: string, target: string, lines: string[], body: Uint8Array | null | undefined, receiver: Receiver, trailers?: string[]): Exchange;
}

export interface ServerConstructor {
  new (optsOrHandler?: ServerOptions | HttpHandler | null, handler?: HttpHandler): Server;
  (this: any, optsOrHandler?: ServerOptions | HttpHandler | null, handler?: HttpHandler): void;
  prototype: any;
}

const kIncomingMessage = Symbol("IncomingMessage");
const kServerResponse = Symbol("ServerResponse");

/** The options that are a number: what they are without one. */
const DURATIONS = {
  requestTimeout: 300_000,
  headersTimeout: TIMEOUTS.HTTP_HEADERS,
  keepAliveTimeout: TIMEOUTS.HTTP_KEEP_ALIVE,
  keepAliveTimeoutBuffer: 1000,
  connectionsCheckingInterval: 30_000,
};
/** Those that are on or off. */
const SWITCHES = { insecureHTTPParser: undefined, requireHostHeader: true, joinDuplicateHeaders: undefined, rejectNonStandardBodyWrites: false };

export const Server = function Server(this: any, options?: ServerOptions | HttpHandler | null, handler?: HttpHandler) {
  if (!(this instanceof (Server as any))) return new (Server as any)(options, handler);
  if (typeof options === "function") {
    handler = options;
    options = {};
  } else if (options === null || options === undefined) {
    options = {};
  } else {
    requireObject(options, "options");
  }
  TcpServer.call(this);

  this[kIncomingMessage] = options.IncomingMessage || IncomingMessage;
  this[kServerResponse] = options.ServerResponse || ServerResponse;
  if (options.maxHeaderSize !== undefined) requireInteger(options.maxHeaderSize, "maxHeaderSize", 0);
  this.maxHeaderSize = options.maxHeaderSize;
  for (const [name, usual] of Object.entries(DURATIONS)) {
    const given = options[name];
    if (given !== undefined) requireInteger(given, name, 0);
    this[name] = given ?? (name === "headersTimeout" ? Math.min(usual, this.requestTimeout) : usual);
  }
  if (this.requestTimeout > 0 && this.headersTimeout > this.requestTimeout) {
    throw outOfRange("headersTimeout", "<= requestTimeout", this.headersTimeout);
  }
  for (const [name, usual] of Object.entries(SWITCHES)) {
    const given = options[name];
    if (given !== undefined) requireBoolean(given, `options.${name}`);
    this[name] = given ?? usual;
  }
  if (options.shouldUpgradeCallback !== undefined) requireFunction(options.shouldUpgradeCallback, "options.shouldUpgradeCallback");
  this.shouldUpgradeCallback = options.shouldUpgradeCallback ?? function (this: Server) {
    return this.listenerCount("upgrade") > 0;
  };
  this.httpAllowHalfOpen = false;
  this.timeout = 0;
  this.maxHeadersCount = null;
  this.maxRequestsPerSocket = 0;
  this._uniqueHeaders = options.uniqueHeaders;
  Object.defineProperty(this, kOnFailure, { value: { request: requestFailed } });

  if (handler) this.on("request", handler);
} as unknown as ServerConstructor;

Object.setPrototypeOf(Server.prototype, TcpServer.prototype);
Object.setPrototypeOf(Server, TcpServer);

// (programs in this pod and the browser find the server by its port)
Server.prototype._claim = function _claim(port: number): boolean {
  return addServer(port, this);
};

Server.prototype._unbind = function _unbind(): void {
  const port = this._addr?.port;
  TcpServer.prototype._unbind.call(this);
  if (getServer(port) === this) removeServer(port);
};

Server.prototype.setTimeout = function setTimeout(ms?: number, handler?: () => void): any {
  this.timeout = ms;
  if (handler) this.on("timeout", handler);
  return this;
};

// (a connection here is there for one request)
Server.prototype.closeIdleConnections = function closeIdleConnections(): void {};

// With the option captureRejections. The answer to an error, as Node gives it.
Server.prototype[Symbol.for("nodejs.rejection")] = function (error: Error, event: string, ...args: any[]): void {
  if (event === "request") answerFailure(args[1]);
  else this.emit("error", error);
};

function answerFailure(response: ServerResponse): void {
  if (response.headersSent || response.writableEnded) {
    response.destroy();
    return;
  }
  for (const name of response.getHeaderNames()) response.removeHeader(name);
  response.statusCode = 500;
  response.end(STATUS_CODES[500]);
}

/** For the terminal, also when it happens in a worker: a 500 alone doesn't say why. */
function report(line: string): void {
  try { console.error(line); } catch { /* nowhere to write to */ }
  try { (globalThis as any).process?.stderr?.write(line); } catch { /* same */ }
}

// Node would end the program here. Nodepod reports it and answers, so that one
// request that fails doesn't take a dev server along.
function requestFailed(error: unknown, request: IncomingMessage, response: ServerResponse): void {
  const stack = (error as Error)?.stack?.split("\n").slice(0, 8).join("\n") ?? "";
  report(`[nodepod] error on ${request.method} ${request.url}: ${(error as Error)?.message || String(error)}\n${stack}\n`);
  try {
    if (!response.headersSent) answerFailure(response);
    else if (!response.writableEnded) response.end();
  } catch { /* the response can't be used any more */ }
}

let nextPeerPort = 49152;

function makeConnection(server: any): TcpSocket {
  const socket = new TcpSocket();
  socket.remoteAddress = "127.0.0.1";
  socket.remotePort = nextPeerPort;
  nextPeerPort = nextPeerPort < 65535 ? nextPeerPort + 1 : 49152;
  socket.remoteFamily = "IPv4";
  socket.localPort = server.address()?.port ?? 0;
  (socket as any).readyState = "open";
  return socket;
}

function makeRequest(server: any, socket: TcpSocket, method: string, target: string, lines: string[]): IncomingMessage {
  const request = new server[kIncomingMessage](socket) as IncomingMessage;
  request.httpVersion = "1.1";
  request.httpVersionMajor = request.httpVersionMinor = 1;
  request.method = method;
  request.url = target;
  request.upgrade = false;
  request.joinDuplicateHeaders = !!server.joinDuplicateHeaders;
  request._addHeaderLines(lines);
  return request;
}

// how much can wait for the other side before a program that writes has to
const HIGH_WATER_MARK = 65536;

Server.prototype[kServe] = function serve(
  method: string,
  target: string,
  lines: string[],
  body: Uint8Array | null | undefined,
  receiver: Receiver,
  trailers: string[] = [],
): Exchange {
  const socket = makeConnection(this);
  // (a request under way keeps a program going, also when it takes no new ones)
  const handle = getRegistry().register("TCPSocketWrap");
  const request = makeRequest(this, socket, method, target, lines);
  const response = new this[kServerResponse](request, {
    highWaterMark: HIGH_WATER_MARK,
    rejectNonStandardBodyWrites: this.rejectNonStandardBodyWrites,
  });
  response._keepAliveTimeout = this.keepAliveTimeout;
  response.shouldKeepAlive = !/(?:^|\W)close(?:$|\W)/i.test(String(request.headers.connection));
  setUniqueHeaders(response, this._uniqueHeaders);

  // The other side hears everything a moment later, as it would over a
  // network: not while the program is still in the middle of its handler.
  let steps: (() => void)[] = [];
  let waiting = 0;
  let isFull = false;
  let isOver = false;
  const later = (step: () => void): void => {
    if (steps.push(step) === 1) queueMicrotask(() => queueMicrotask(takeSteps));
  };
  const takeSteps = (): void => {
    for (const step of steps) step(); // (also those that are added meanwhile)
    steps = [];
    if (!isFull) drained(response);
  };
  response[kDelivery] = {
    head: () => {
      socket._touch();
      later(() => receiver.head(response));
    },
    information: (status, message, rest) => later(() => receiver.information?.(status, message, rest)),
    body: (bytes) => {
      socket._touch();
      waiting += bytes.length;
      later(() => {
        waiting -= bytes.length;
        if (receiver.body(bytes) === false) isFull = true;
      });
      return !isFull && waiting < HIGH_WATER_MARK;
    },
    end: (sent) => {
      if (response.destroyed) return;
      isOver = true;
      queueMicrotask(sent);
      later(() => receiver.end(sentTrailers(response)));
    },
  } satisfies ResponseDelivery;

  socket.on("timeout", () => {
    const heard = [!request.complete && request.emit("timeout", socket), response.emit("timeout", socket), this.emit("timeout", socket)];
    if (!heard.includes(true)) socket.destroy();
  });
  socket.on("error", (error: Error) => this.emit("clientError", error, socket));
  socket.on("close", () => {
    handle.close();
    if (isOver) return;
    request.destroy(nodeError(Error, "ECONNRESET", "aborted"));
    later(() => receiver.fail());
  });
  response.on("finish", () => {
    if (!(request as any)._consuming) request._dump();
    response.detachSocket(socket);
    queueMicrotask(() => {
      responseClosed(response);
      socket.destroy();
    });
  });
  if (this.timeout) socket.setTimeout(this.timeout);
  this._addConnection(socket);
  response.assignSocket(socket);

  // what there is of the body waits for the handler: it can read at once
  if (body?.length) request.push(body);
  const expected = request.headers.expect as string | undefined;
  if (expected === undefined) {
    this.emit("request", request, response);
  } else if (/(?:^|\W)100-continue(?:$|\W)/i.test(expected)) {
    response._expect_continue = true;
    if (this.listenerCount("checkContinue") > 0) {
      this.emit("checkContinue", request, response);
    } else {
      response.writeContinue();
      this.emit("request", request, response);
    }
  } else if (this.listenerCount("checkExpectation") > 0) {
    this.emit("checkExpectation", request, response);
  } else {
    response.writeHead(417);
    response.end();
  }
  request.complete = true;
  request._addHeaderLines(trailers);
  request.push(null);

  return {
    drained: () => {
      isFull = false;
      if (steps.length === 0) drained(response);
    },
    cancel: () => void socket.destroy(),
  };
};

Server.prototype.dispatchUpgrade = function dispatchUpgrade(
  target: string,
  headers: Record<string, string>,
): { req: IncomingMessage; socket: TcpSocket } {
  const socket = makeConnection(this);
  const req = makeRequest(this, socket, "GET", target, toLines({ ...headers, upgrade: "websocket", connection: "Upgrade" }));
  req.upgrade = true;
  req.complete = true;
  req.push(null);

  queueMicrotask(() => {
    if (this.listenerCount("upgrade") === 0) {
      // no 'upgrade' handler means WS handshake never writes, silently breaks HMR, surface it instead of hanging
      console.warn(`[http.dispatchUpgrade] no 'upgrade' listener on server for ${target} — WS handshake will not complete`);
    }
    this._addConnection(socket);
    this.emit("upgrade", req, socket, Buffer.alloc(0));
  });

  return { req, socket };
};

function toLines(headers: HeaderRecord): string[] {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) lines.push(name, String(item));
  }
  return lines;
}

// response bodies built for a completed response and referenced nowhere else
const ownedResponseBodies = new WeakSet<object>();

/** Whether `body` is a completed response's own buffer: who ships it on may hand its memory over. */
export function isOwnedResponseBody(body: unknown): boolean {
  return typeof body === "object" && body !== null && ownedResponseBodies.has(body);
}

/** Has a request answered, and gives the response when all of it is there. */
Server.prototype.dispatchRequest = function dispatchRequest(
  method: string,
  target: string,
  headers: Record<string, string>,
  payload?: Buffer | string,
): Promise<CompletedResponse> {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const lines = toLines(headers);
  const names = Object.keys(headers).map((name) => name.toLowerCase());
  if (body && !names.includes("content-length") && !names.includes("transfer-encoding")) {
    lines.push("content-length", String(body.byteLength));
  }
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let response: ServerResponse;
    const timer = setTimeout(() => {
      // tell the user which request stalled so they can correlate it with
      // whatever wasi/rolldown chatter was going on
      const problem = `timed out after ${TIMEOUTS.HTTP_DISPATCH_SAFETY}ms for ${method} ${target}`;
      report(`[nodepod] dispatchRequest ${problem}, middleware never responded\n`);
      reject(new Error(`dispatchRequest ${problem}`));
      exchange.cancel();
    }, TIMEOUTS.HTTP_DISPATCH_SAFETY);
    const exchange: Exchange = this[kServe](method, target, lines, body, {
      head: (sent: ServerResponse) => void (response = sent),
      body: (bytes: Uint8Array) => void chunks.push(bytes),
      end: () => {
        clearTimeout(timer);
        const whole = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks);
        ownedResponseBodies.add(whole);
        resolve({
          statusCode: response.statusCode,
          statusMessage: response.statusMessage,
          headers: sentHeaders(sentLines(response)),
          body: whole,
        });
      },
      fail: () => {
        clearTimeout(timer);
        reject(nodeError(Error, "ECONNRESET", "socket hang up"));
      },
    } satisfies Receiver);
  });
};

export function createServer(options?: ServerOptions | HttpHandler | null, handler?: HttpHandler): Server {
  return new Server(options, handler);
}

// request / get

type OnResponse = (response: IncomingMessage) => void;

export function request(
  first: string | URL | ConnectionOptions,
  second?: ConnectionOptions | OnResponse,
  third?: OnResponse,
): ClientRequest {
  return new ClientRequest(first, second, third);
}

export function get(
  first: string | URL | ConnectionOptions,
  second?: ConnectionOptions | OnResponse,
  third?: OnResponse,
): ClientRequest {
  const made = request(first, second, third);
  made.end();
  return made;
}

// the browser's own
export const { WebSocket, CloseEvent, MessageEvent } = globalThis;

/** How many bytes the headers of a message may take. */
export const maxHeaderSize = 16384;

/** How many idle parsers Node keeps to use again. The browser parses here. */
export function setMaxIdleHTTPParsers(max: number): void {
  requireInteger(max, "max", 1);
}

export default {
  Server,
  OutgoingMessage,
  validateHeaderName,
  validateHeaderValue,
  maxHeaderSize,
  setMaxIdleHTTPParsers,
  WebSocket,
  CloseEvent,
  MessageEvent,
  IncomingMessage,
  ServerResponse,
  ClientRequest,
  createServer,
  request,
  get,
  STATUS_CODES,
  METHODS,
  getServer,
  getAllServers,
  setServerListenCallback,
  setServerCloseCallback,
  setHttpClientBridge,
  dispatchLocalRequest,
  isLoopbackHostname,
  Agent,
  globalAgent,
  decodeFrame,
  encodeFrame,
};
