// http.ClientRequest: a request and the response it gets, from a server in this
// pod or, with the browser's fetch(), from outside. Ported from Node.js (see
// THIRD-PARTY-NOTICES.md), apart from what carries the bytes.

import { resolveProxyUrl } from "../cross-origin.js";
import { invalidArgType, nodeError, requireBoolean, requireDuration, requireSignal, requireString } from "../helpers/argument-errors.js";
import { getRegistry } from "../helpers/event-loop.js";
import { getHttpClientBridge, getServer, isLoopbackHostname, kServe, type Exchange, type Receiver } from "../helpers/http-servers.js";
import { abortError, onAbort } from "../helpers/stream-checks.js";
import { decodeFrame, encodeFrame, WS_GUID } from "../helpers/websocket-frames.js";
import { Buffer } from "./buffer.js";
import { createHash } from "./crypto.js";
import { fetchHeadersToNodeRecord } from "./fetch-response.js";
import { globalAgent, secureGlobalAgent, type Agent } from "./http-agent.js";
import { IncomingMessage } from "./http-incoming.js";
import { STATUS_CODES } from "../constants/http.js";
import { TcpSocket } from "./net.js";
import {
  _checkIsHttpToken,
  drained,
  kDelivery,
  OutgoingMessage,
  sentHeaders,
  sentLines,
  sentTrailers,
  setUniqueHeaders,
  type Delivery,
} from "./outgoing-message.js";
import { setImmediate } from "./timers.js";
import { urlToHttpOptions } from "./url.js";

// capture real browser WebSocket before any bundled lib can overwrite it
const _runningInBrowser =
  typeof window !== "undefined" && typeof window.document !== "undefined";
const _NativeWebSocket: typeof globalThis.WebSocket | null =
  _runningInBrowser && typeof globalThis.WebSocket === "function"
    ? globalThis.WebSocket
    : null;

export interface ConnectionOptions {
  method?: string;
  path?: string;
  headers?: Record<string, string | string[] | number> | string[] | [string, string][];
  protocol?: string | null;
  hostname?: string | null;
  host?: string | null;
  port?: number | string | null;
  defaultPort?: number | string;
  /** "user:password" */
  auth?: string | null;
  agent?: Agent | false | null;
  timeout?: number;
  signal?: AbortSignal;
  setHost?: boolean;
  setDefaultHeaders?: boolean;
  joinDuplicateHeaders?: boolean;
  uniqueHeaders?: unknown;
  socketPath?: string;
  _defaultAgent?: Agent;
}

type OnResponse = (response: IncomingMessage) => void;

export interface ClientRequest extends OutgoingMessage {
  method: string;
  path: string;
  host: string;
  protocol: string;
  agent: Agent | undefined;
  res: IncomingMessage | null;
  aborted: boolean;
  reusedSocket: boolean;
  maxHeadersCount: number | null;
  timeout?: number;
  abort(): void;
  clearTimeout(handler?: () => void): this;
  setNoDelay(noDelay?: boolean): void;
  setSocketKeepAlive(enable?: boolean, initialDelay?: number): void;
  onSocket(socket: TcpSocket, error?: Error): void;
}

export interface ClientRequestConstructor {
  new (input: string | URL | ConnectionOptions, options?: ConnectionOptions | OnResponse, callback?: OnResponse): ClientRequest;
  (this: any, input: string | URL | ConnectionOptions, options?: ConnectionOptions | OnResponse, callback?: OnResponse): void;
  prototype: any;
}

// (a request with one of these has no body, unless something says it has)
const WITHOUT_BODY = new Set(["GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"]);
const UNESCAPED_PATH = /[^\u0021-\u00ff]/;
const CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;

// what the browser settles itself, and doesn't let a program set
const OF_THE_CONNECTION = [
  "connection", "content-length", "expect", "host", "keep-alive", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade",
];

// Whatever the message waits for now (the answer of a server, a fetch): ends when it is destroyed.
const kController = Symbol("controller");
const kHandle = Symbol("handle");

const connectionReset = (message: string) => nodeError(Error, "ECONNRESET", message);

function requireHost(host: unknown, name: string): string | null | undefined {
  if (host !== null && host !== undefined && typeof host !== "string") {
    throw invalidArgType(`options.${name}`, "of type string or one of undefined or null", host);
  }
  return host as string | null | undefined;
}

const isUrl = (value: any): value is URL =>
  value instanceof URL || !!(value && typeof value === "object" && value.href && value.protocol && value.auth === undefined && value.path === undefined);

export const ClientRequest = function ClientRequest(this: any, input: any, options?: any, callback?: OnResponse) {
  if (!this) return;
  OutgoingMessage.call(this);

  if (typeof input === "string") input = urlToHttpOptions(new URL(input));
  else if (isUrl(input)) input = urlToHttpOptions(input);
  else {
    callback = options;
    options = input;
    input = null;
  }
  if (typeof options === "function") {
    callback = options;
    options = input || {};
  } else {
    options = Object.assign(input || {}, options);
  }

  const defaultAgent: Agent = options._defaultAgent || globalAgent;
  let { agent } = options;
  if (agent === false) agent = new (defaultAgent.constructor as any)();
  else if (agent === null || agent === undefined) agent = typeof options.createConnection === "function" ? agent : defaultAgent;
  else if (typeof agent.addRequest !== "function") {
    throw invalidArgType("options.agent", "one of Agent-like Object, undefined, or false", agent);
  }
  this.agent = agent;

  const protocol = options.protocol || defaultAgent.protocol;
  if (options.path && UNESCAPED_PATH.test(String(options.path))) {
    throw nodeError(TypeError, "ERR_UNESCAPED_CHARACTERS", "Request path contains unescaped characters");
  }
  // (Agents that are for both protocols have getters: those can't tell here which one is asked for.)
  const of = (name: "protocol" | "defaultPort") => (agent && Object.hasOwn(agent, name) ? agent[name] : undefined);
  const expected = agent ? of("protocol") : defaultAgent.protocol;
  if (expected && protocol !== expected) {
    throw nodeError(TypeError, "ERR_INVALID_PROTOCOL", `Protocol "${protocol}" not supported. Expected "${expected}"`);
  }

  const defaultPort = options.defaultPort || of("defaultPort") || (protocol === "https:" ? 443 : 80);
  const port = options.port || defaultPort;
  const host = requireHost(options.hostname, "hostname") || requireHost(options.host, "host") || "localhost";
  const ownHeaders = options.setDefaultHeaders !== false;
  this._removedConnection = this._removedContLen = this._removedTE = !ownHeaders;
  this.socketPath = options.socketPath;
  if (options.timeout !== undefined) {
    this.timeout = requireDuration(options.timeout, "timeout");
  }
  if (options.method !== undefined && options.method !== null) requireString(options.method, "options.method");
  if (options.method && !_checkIsHttpToken(options.method)) {
    throw nodeError(TypeError, "ERR_INVALID_HTTP_TOKEN", `Method must be a valid HTTP token ["${options.method}"]`);
  }
  this.method = (options.method || "GET").toUpperCase();
  this.maxHeaderSize = options.maxHeaderSize;
  if (options.insecureHTTPParser !== undefined) requireBoolean(options.insecureHTTPParser, "options.insecureHTTPParser");
  this.insecureHTTPParser = options.insecureHTTPParser;
  this.joinDuplicateHeaders = options.joinDuplicateHeaders;
  this.path = options.path || "/";
  if (callback) this.once("response", callback);
  this.useChunkedEncodingByDefault = !WITHOUT_BODY.has(this.method);

  this._ended = false;
  this.res = null;
  this.aborted = false;
  this.upgradeOrConnect = false;
  this.parser = null;
  this.maxHeadersCount = null;
  this.reusedSocket = false;
  this.host = host;
  this.protocol = protocol;
  this._port = Number(port);
  this.shouldKeepAlive = !!agent && (agent.keepAlive || Number.isFinite(agent.maxSockets));
  this._last = !this.shouldKeepAlive;

  const pending: Buffer[] = [];
  // what was written in one go: after so much, a program that minds waits for
  // 'drain', as it would for a socket
  let burst = 0;
  this[kDelivery] = {
    head: () => {
      // (nobody has to say that there is room for the body)
      if (CONTINUE.test(String(this.getHeader("expect")))) queueMicrotask(() => this.emit("continue"));
    },
    body: (bytes) => {
      pending.push(bytes as Buffer);
      if (burst < this.writableHighWaterMark && (burst += bytes.length) >= this.writableHighWaterMark) {
        setImmediate(() => {
          burst = 0;
          drained(this);
        });
      }
      return burst < this.writableHighWaterMark;
    },
    end: (sent) => void exchange(this, pending.length > 0 ? Buffer.concat(pending) : undefined, sent),
  } satisfies Delivery;
  this[kController] = new AbortController();
  this[kHandle] = null;

  setUniqueHeaders(this, options.uniqueHeaders);
  if (Array.isArray(options.headers)) {
    this._storeHeader(`${this.method} ${this.path} HTTP/1.1\r\n`, options.headers);
  } else {
    for (const [name, value] of Object.entries(options.headers ?? {})) this.setHeader(name, value);
    if (!this.getHeader("host") && (options.setHost !== undefined ? options.setHost : ownHeaders)) {
      const name = host.includes(":") && host[0] !== "[" ? `[${host}]` : host;
      this.setHeader("Host", Number(port) === Number(defaultPort) ? name : `${name}:${port}`);
    }
    if (options.auth && !this.getHeader("authorization")) {
      this.setHeader("Authorization", `Basic ${Buffer.from(options.auth).toString("base64")}`);
    }
    const named = this.getHeader("host");
    if (named) requireString(named, "options.headers.host");
    if (this.getHeader("expect")) this.flushHeaders();
  }

  if (options.signal) {
    requireSignal(options.signal, "signal");
    const signal: AbortSignal = options.signal;
    const abort = () => this.destroy(abortError(signal.reason));
    if (signal.aborted) queueMicrotask(abort);
    else this.once("close", onAbort(signal, abort));
  }

  const socket = new TcpSocket();
  socket.encrypted = protocol === "https:";
  queueMicrotask(() => this.onSocket(socket));
} as unknown as ClientRequestConstructor;

Object.setPrototypeOf(ClientRequest.prototype, OutgoingMessage.prototype);
Object.setPrototypeOf(ClientRequest, OutgoingMessage);

const proto = ClientRequest.prototype;

proto.onSocket = function onSocket(socket: TcpSocket): void {
  if (this.destroyed) return;
  this.socket = socket;
  (socket as any)._httpMessage = this;
  socket.on("timeout", () => {
    this.emit("timeout");
    this.res?.emit("timeout");
  });
  socket.on("error", (error) => fail(this, error));
  // A program that ends the connection, without asking the request. (With a
  // response that was destroyed, the end of that is the end of this.)
  socket.on("close", () => {
    if (!this.res?.destroyed) this.destroy();
  });
  // (Node's own agents have a timeout too. A program that listens for it means that of its request.)
  const ms = this.timeout ?? (this.agent === globalAgent || this.agent === secureGlobalAgent ? undefined : this.agent?.options?.timeout);
  if (ms) socket.setTimeout(ms);
  this.emit("socket", socket);
  if (this.finished) this._finish();
};

proto._implicitHeader = function _implicitHeader(): void {
  if (this._header) throw nodeError(Error, "ERR_HTTP_HEADERS_SENT", "Cannot render headers after they are sent to the client");
  this._storeHeader(`${this.method} ${this.path} HTTP/1.1\r\n`);
};

proto.setTimeout = function setTimeout(ms: number, handler?: () => void): ClientRequest {
  if (this._ended) return this;
  this.timeout = ms = requireDuration(ms, "msecs");
  if (handler) this.once("timeout", handler);
  this.socket?.setTimeout(ms);
  return this;
};

proto.clearTimeout = function clearTimeout(handler?: () => void): ClientRequest {
  return this.setTimeout(0, handler);
};

// (the browser settles these)
proto.setNoDelay = function setNoDelay(): void {};
proto.setSocketKeepAlive = function setSocketKeepAlive(): void {};

proto.abort = function abort(): void {
  if (this.aborted) return;
  this.aborted = true;
  queueMicrotask(() => this.emit("abort"));
  this.destroy();
};

proto.destroy = function destroy(error?: Error): ClientRequest {
  if (this.destroyed) return this;
  this.destroyed = true;
  this.res?._dump();
  // (nock has requests that were never made by the function above: those live as long as their socket)
  if (!this[kController]) {
    this.socket?.destroy(error);
    return this;
  }
  this[kController].abort();
  queueMicrotask(() => {
    if (error) this.emit("error", error);
    // (who calls it off before there is a connection knows that)
    else if (!this.res && !(this.aborted && !this.socket)) this.emit("error", connectionReset("socket hang up"));
    if (this.res && !this.res.complete) this.res.destroy(connectionReset("aborted"));
    closed(this);
  });
  return this;
};

/** The end of a request, however it came. */
function closed(request: any): void {
  if (request._closed) return;
  request.destroyed = true;
  request._closed = true;
  request[kController].abort();
  release(request);
  request.emit("close");
  request.socket?.destroy();
}

/** An answer is awaited: that keeps the program going. */
function hold(request: any): void {
  if (!request._closed) request[kHandle] ??= getRegistry().register("TCPSocketWrap");
}

/** Nothing is awaited any more: this request doesn't keep the program going. */
function release(request: any): void {
  request[kHandle]?.close();
  request[kHandle] = null;
}

function fail(request: any, error: unknown): void {
  if (request.destroyed) return;
  if (request.res) {
    request.destroy();
    return;
  }
  request.destroyed = true;
  release(request);
  request.emit("error", error);
  closed(request);
}

/** Gives the program the response, of which the body is still to come. */
function respond(request: any, status: number, message: string, lines: string[]): any {
  const response = new IncomingMessage(request.socket ?? undefined) as any;
  response.httpVersion = "1.1";
  response.httpVersionMajor = response.httpVersionMinor = 1;
  response.statusCode = status;
  response.statusMessage = message;
  response.upgrade = false;
  response.joinDuplicateHeaders = !!request.joinDuplicateHeaders;
  response._addHeaderLines(lines);
  response.req = request;
  request.res = response;
  request.socket?._touch();
  response.on("end", () => (request._ended = true));
  response.on("close", () => queueMicrotask(() => closed(request)));
  if (!request.emit("response", response)) response._dump();
  return response;
}

function finish(request: any, response: any, trailers: string[] = []): void {
  if (response.destroyed) return;
  response.complete = true;
  response._addHeaderLines(trailers);
  release(request);
  response.push(null);
}

async function exchange(request: any, body: Buffer | undefined, sent: () => void): Promise<void> {
  // Not before what follows end(), and the event 'socket'. And in a task of its
  // own: a program that asks again and again until something has changed would
  // otherwise leave no time for that to happen.
  await new Promise((resolve) => setImmediate(resolve));
  if (request.destroyed) return;
  hold(request);
  try {
    const { host } = request;
    const upgrade = request.getHeader("upgrade");
    const endpoint = `${request.protocol}//${host.includes(":") && host[0] !== "[" ? `[${host}]` : host}:${request._port}${request.path}`;
    if (String(upgrade).toLowerCase() === "websocket") {
      release(request);
      bridgeWebSocket(request, endpoint);
    } else if (isLoopbackHostname(host)) {
      await askLocalServer(request, body, sent);
    } else {
      sent();
      await askOutside(request, endpoint, body);
    }
  } catch (error) {
    fail(request, error);
  }
}

async function askLocalServer(request: any, body: Buffer | undefined, sent: () => void): Promise<void> {
  const { method, path, host, _port: port } = request;
  const lines = sentLines(request);
  const server = getServer(port);
  if (server) {
    sent();
    let response: any;
    const exchange: Exchange = server[kServe](method, path, lines, body, {
      head: (answer) => {
        if (request.destroyed) return;
        response = respond(request, answer.statusCode, answer.statusMessage, sentLines(answer));
        onRead(response, () => exchange.drained());
      },
      information: (status, text, rest) => {
        const headers = sentHeaders(rest);
        request.emit("information", { httpVersion: "1.1", httpVersionMajor: 1, httpVersionMinor: 1, statusCode: status, statusMessage: text, headers, rawHeaders: rest });
      },
      body: (bytes) => {
        if (!response || response.destroyed) return true;
        request.socket?._touch();
        return response.push(bytes);
      },
      end: (trailers) => response && finish(request, response, trailers),
      fail: () => {
        if (!response?.complete) fail(request, connectionReset("socket hang up"));
      },
    } satisfies Receiver, sentTrailers(request));
    (request[kController] as AbortController).signal.addEventListener("abort", () => exchange.cancel(), { once: true });
    return;
  }

  const bridge = getHttpClientBridge();
  if (!bridge) {
    const error = nodeError(Error, "ECONNREFUSED", `connect ECONNREFUSED ${host}:${port}`);
    throw Object.assign(error, { errno: -111, syscall: "connect", address: host, port });
  }
  sent();
  const result = await bridge(port, method, path, sentHeaders(lines) as Record<string, string>, body);
  if (request.destroyed) return;
  const response = respond(request, result.statusCode, result.statusMessage, toLines(result.headers));
  if (method !== "HEAD" && result.body?.length) response.push(typeof result.body === "string" ? Buffer.from(result.body) : result.body);
  finish(request, response);
}

/** `listener` hears each time the program wants more of the body. */
function onRead(response: any, listener: () => void): void {
  const read = response._read;
  response._read = function (size: number) {
    read.call(this, size);
    listener();
  };
}

function toLines(headers: Record<string, string | string[] | undefined>): string[] {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) lines.push(name, String(item));
  }
  return lines;
}

async function askOutside(request: any, endpoint: string, body: Buffer | undefined): Promise<void> {
  const { method } = request;
  const headers = sentHeaders(sentLines(request)) as Record<string, string>;
  for (const name of OF_THE_CONNECTION) delete headers[name];
  const answer = await fetch(resolveProxyUrl(endpoint), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : (body as BodyInit | undefined),
    signal: request[kController].signal,
  });
  if (request.destroyed) return;

  const received = fetchHeadersToNodeRecord(answer.headers);
  // the browser has undone the compression already
  if (received["content-encoding"]) {
    delete received["content-encoding"];
    delete received["content-length"];
  }
  const message = answer.statusText || STATUS_CODES[answer.status] || "";
  const response = respond(request, answer.status, message, toLines(received));
  if (method === "HEAD" || !answer.body?.getReader) {
    const rest = method === "HEAD" ? null : Buffer.from(await answer.arrayBuffer());
    if (rest?.length) response.push(rest);
    finish(request, response);
    return;
  }

  // as it comes, and no faster than the program reads it
  let wake: (() => void) | null = null;
  onRead(response, () => {
    wake?.();
    wake = null;
  });
  const reader = answer.body.getReader();
  response.once("close", () => {
    wake?.();
    if (!response.complete) reader.cancel().catch(() => {});
  });
  while (!response.destroyed) {
    const { done, value } = await reader.read();
    if (done) break;
    request.socket?._touch();
    if (!response.destroyed && !response.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
      // (nothing is awaited from outside now: a program that doesn't read on can end)
      release(request);
      await new Promise<void>((resolve) => (wake = resolve));
      hold(request);
    }
  }
  finish(request, response);
}

/* ---------- WebSocket upgrade bridge ---------- */

function bridgeWebSocket(request: any, url: string): void {
  const wsUrl = url.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  const wsKey = String(request.getHeader("sec-websocket-key") ?? "");
  const WS = _NativeWebSocket;

  if (!WS) {

    setTimeout(
      () => request.emit("error", new TypeError("No WebSocket available")),
      0,
    );
    return;
  }

  const acceptDigest = createHash("sha1")
    .update(wsKey + WS_GUID)
    .digest("base64") as string;

  let ws: globalThis.WebSocket;
  try {
    ws = new WS(wsUrl);
    ws.binaryType = "arraybuffer";
  } catch (e) {

    setTimeout(
      () => request.emit("error", e instanceof Error ? e : new Error(String(e))),
      0,
    );
    return;
  }

  const pipe = new TcpSocket();
  let outboundBuf = new Uint8Array(0);

  pipe.write = ((
    chunk: Uint8Array | string,
    encOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean => {
    const raw =
      typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk);
    const fn = typeof encOrCb === "function" ? encOrCb : cb;

    const merged = new Uint8Array(outboundBuf.length + raw.length);
    merged.set(outboundBuf, 0);
    merged.set(raw, outboundBuf.length);
    outboundBuf = merged;

    while (outboundBuf.length >= 2) {
      const frame = decodeFrame(outboundBuf);
      if (!frame) break;
      outboundBuf = outboundBuf.slice(frame.consumed);

      if (ws.readyState !== WS.OPEN) continue;

      switch (frame.op) {
        case 0x08:
          ws.close();
          break;
        case 0x09:
          ws.send(frame.data);
          break;
        case 0x0a:
          break; // pong -- ignore
        case 0x01:
          ws.send(new TextDecoder().decode(frame.data));
          break;
        case 0x02:
          ws.send(frame.data);
          break;
      }
    }

    if (fn) queueMicrotask(() => fn(null));
    return true;
  }) as any;



  ws.onopen = () => {
    const fakeResp = new IncomingMessage(pipe);
    fakeResp.statusCode = 101;
    fakeResp.statusMessage = "Switching Protocols";
    fakeResp.headers = {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-accept": acceptDigest,
    };
    fakeResp.complete = true;
    fakeResp.push(null);
    request.emit("upgrade", fakeResp, pipe, Buffer.alloc(0));
  };

  ws.onmessage = (ev: MessageEvent) => {
    let payload: Uint8Array;
    let op: number;
    if (typeof ev.data === "string") {
      payload = new TextEncoder().encode(ev.data);
      op = 0x01;
    } else if (ev.data instanceof ArrayBuffer) {
      payload = new Uint8Array(ev.data);
      op = 0x02;
    } else {
      return;
    }
    const frame = encodeFrame(op, payload, false);
    pipe._feedData(Buffer.from(frame));
  };

  ws.onclose = (ev: CloseEvent) => {
    const code = ev.code || 1000;
    const closeBuf = new Uint8Array(2);
    closeBuf[0] = (code >> 8) & 0xff;
    closeBuf[1] = code & 0xff;
    const frame = encodeFrame(0x08, closeBuf, false);
    pipe._feedData(Buffer.from(frame));
    setTimeout(() => {
      pipe._feedEnd();
      // (also when nobody reads it to the end)
      setTimeout(() => pipe.destroy(), 0);
    }, 10);
  };

  ws.onerror = () => {
    pipe.emit("error", new Error("WebSocket transport error"));
    pipe.destroy();
  };

  const origDestroy = pipe.destroy.bind(pipe);
  pipe.destroy = ((e?: Error): TcpSocket => {
    if (ws.readyState === WS.OPEN || ws.readyState === WS.CONNECTING)
      ws.close();
    return origDestroy(e);
  }) as any;
}

/** request() of https. */
export function secureRequest(...args: unknown[]): ClientRequest {
  let options: any = {};
  const [input] = args;
  if (typeof input === "string") options = urlToHttpOptions(new URL(args.shift() as string));
  else if (isUrl(input)) options = urlToHttpOptions(args.shift() as URL);
  if (args[0] && typeof args[0] !== "function") Object.assign(options, args.shift());
  options._defaultAgent = secureGlobalAgent;
  return new ClientRequest(options, args[0] as OnResponse);
}
