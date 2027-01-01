// TCP / net polyfill -- all networking is simulated, no real kernel sockets

import { asyncDisposeSymbol } from "../helpers/dispose-symbols.js";
import { EventEmitter, type EventHandler } from "./events.js";
import { Duplex } from "./stream.js";
import { Buffer } from "./buffer.js";
import { PORT_RANGE } from "../constants/config.js";
import { getRegistry, type Handle } from "../helpers/event-loop.js";
import {
  invalidArgType,
  invalidArgValue,
  nodeError,
  outOfRange,
  received,
  requireDuration,
  requireFunction,
  requireInteger,
  requireSignal,
  requireString,
} from "../helpers/argument-errors.js";
import { withName } from "../helpers/class-names.js";
import { onAbort } from "../helpers/stream-checks.js";
import { inspect } from "./inspect.js";

// (a program that ends isn't kept waiting for one of these)
const startTimer = globalThis.setTimeout.bind(globalThis);
const stopTimer = globalThis.clearTimeout.bind(globalThis);


export interface NetAddress {
  address: string;
  family: string;
  port: number;
}

export interface SocketConfig {
  allowHalfOpen?: boolean;
  readable?: boolean;
  writable?: boolean;
}

export interface ServerConfig {
  allowHalfOpen?: boolean;
  pauseOnConnect?: boolean;
}

export interface BindOptions {
  port?: number | string;
  host?: string;
  backlog?: number;
  signal?: AbortSignal;
}


export interface TcpSocket extends Duplex {
  localAddress: string;
  localPort: number;
  remoteAddress?: string;
  remotePort?: number;
  remoteFamily?: string;
  connecting: boolean;
  pending: boolean;
  destroyed: boolean;
  encrypted: boolean;
  readyState: string;
  bytesRead: number;
  bytesWritten: number;
  connect(portOrOpts: any, hostOrCb?: any, cb?: any): this;
  address(): NetAddress | null;
  setEncoding(enc: BufferEncoding): this;
  setTimeout(ms: number, handler?: () => void): this;
  setNoDelay(v?: boolean): this;
  setKeepAlive(on?: boolean, delay?: number): this;
  ref(): this;
  unref(): this;
  destroy(err?: Error): this;
  _touch(): void;
  _feedData(chunk: Buffer | string): void;
  _feedEnd(): void;
}

export interface TcpSocketConstructor {
  new (cfg?: SocketConfig): TcpSocket;
  (this: any, cfg?: SocketConfig): void;
  prototype: any;
}

export const TcpSocket = function TcpSocket(this: any, cfg?: SocketConfig) {
  if (!(this instanceof (TcpSocket as any))) return new (TcpSocket as any)(cfg);
  // (it emits 'close' itself, with whether an error was the reason)
  Duplex.call(this, { allowHalfOpen: !!cfg?.allowHalfOpen, emitClose: false });

  this._isConnecting = false;
  this._isConnected = false;
  this._peerAddr = "";
  this._peerPort = 0;
  this._selfAddr = "127.0.0.1";
  this._selfPort = 0;

  this.localAddress = "127.0.0.1";
  this.localPort = 0;
  this.remoteAddress = undefined;
  this.remotePort = undefined;
  this.remoteFamily = undefined;
  this.connecting = false;
  this.pending = false;
  this.encrypted = false;
  this.readyState = "closed";
  this.bytesRead = 0;
  this.bytesWritten = 0;
  this._quietTimer = null;
  this._quietMs = 0;
} as unknown as TcpSocketConstructor;

Object.setPrototypeOf(TcpSocket.prototype, Duplex.prototype);

TcpSocket.prototype.connect = function connect(
  portOrOpts: number | { port: number; host?: string },
  hostOrCb?: string | (() => void),
  cb?: () => void,
): any {
  let port: number;
  let host = "127.0.0.1";
  let done: (() => void) | undefined;

  if (typeof portOrOpts === "number") {
    port = portOrOpts;
    if (typeof hostOrCb === "string") {
      host = hostOrCb;
      done = cb;
    } else done = hostOrCb;
  } else {
    port = portOrOpts.port;
    host = portOrOpts.host ?? "127.0.0.1";
    done = typeof hostOrCb === "function" ? hostOrCb : cb;
  }

  this._isConnecting = true;
  this.connecting = true;
  this._peerAddr = host;
  this._peerPort = port;
  this.remoteAddress = host;
  this.remotePort = port;
  this.remoteFamily = "IPv4";
  this.readyState = "opening";

  // keep the loop alive while connected, released on destroy
  if (!this._elHandle) this._elHandle = getRegistry().register("TCPSocketWrap");

  const self = this;
  queueMicrotask(() => {
    self._isConnecting = false;
    self._isConnected = true;
    self.connecting = false;
    self.readyState = "open";
    self.emit("connect");
    if (done) done();
  });

  return this;
};

TcpSocket.prototype.address = function address(): NetAddress | null {
  if (!this._isConnected) return null;
  return { address: this._selfAddr, family: "IPv4", port: this._selfPort };
};

/** 'timeout' comes once nothing has been sent or received for `ms`. */
TcpSocket.prototype.setTimeout = function setTimeout(ms: number, handler?: () => void): any {
  if (this.destroyed) return this;
  this.timeout = ms;
  this._quietMs = ms = requireDuration(ms, "msecs");
  stopTimer(this._quietTimer);
  this._quietTimer = null;
  if (handler !== undefined) requireFunction(handler, "callback");
  if (ms === 0) {
    if (handler) this.removeListener("timeout", handler);
    return this;
  }
  this._touch();
  if (handler) this.once("timeout", handler);
  return this;
};

function awaitQuiet(socket: any, ms: number): void {
  socket._quietTimer = startTimer(() => {
    const left = socket._lastActive + socket._quietMs - Date.now();
    socket._quietTimer = null;
    if (left > 0) awaitQuiet(socket, left);
    else socket.emit("timeout");
  }, ms);
}

/** Something was sent or received. */
TcpSocket.prototype._touch = function _touch(): void {
  this._lastActive = Date.now();
  if (!this._quietTimer && this._quietMs && !this.destroyed) awaitQuiet(this, this._quietMs);
};

TcpSocket.prototype.setNoDelay = function setNoDelay(_v?: boolean): any {
  return this;
};

TcpSocket.prototype.setKeepAlive = function setKeepAlive(_on?: boolean, _delay?: number): any {
  return this;
};

TcpSocket.prototype.ref = function ref(): any {
  (this._elHandle as Handle | null)?.ref();
  return this;
};

TcpSocket.prototype.unref = function unref(): any {
  (this._elHandle as Handle | null)?.unref();
  return this;
};

TcpSocket.prototype._destroy = function _destroy(err: Error | null, callback: (err: Error | null) => void): void {
  this._isConnected = false;
  stopTimer(this._quietTimer);
  this._quietTimer = null;
  this.readyState = "closed";
  (this._elHandle as Handle | null)?.close();
  this._elHandle = null;
  callback(err);
  // (after the event 'error')
  queueMicrotask(() => this.emit("close", !!err));
};

TcpSocket.prototype._feedData = function _feedData(chunk: Buffer | string): void {
  const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
  this._touch();
  this.push(buf);
};

TcpSocket.prototype._feedEnd = function _feedEnd(): void {
  this.push(null);
};


export interface TcpServer extends EventEmitter {
  listening: boolean;
  maxConnections?: number;
  listen(portOrOpts?: any, hostOrCb?: any, backlogOrCb?: any, cb?: any): this;
  address(): NetAddress | null;
  close(cb?: (err?: Error) => void): this;
  getConnections(cb?: (err: Error | null, n: number) => void): void;
  ref(): this;
  unref(): this;
  closeAllConnections(): void;
  /** Takes the port. False if another server has it. */
  _claim(port: number): boolean;
  _acceptConnection(sock: TcpSocket): void;
  _addConnection(sock: TcpSocket): void;
}

export interface TcpServerConstructor {
  new (cfgOrHandler?: ServerConfig | ((sock: TcpSocket) => void), handler?: (sock: TcpSocket) => void): TcpServer;
  (this: any, cfgOrHandler?: ServerConfig | ((sock: TcpSocket) => void), handler?: (sock: TcpSocket) => void): void;
  prototype: any;
}

export const TcpServer = function TcpServer(
  this: any,
  cfgOrHandler?: ServerConfig | ((sock: TcpSocket) => void),
  handler?: (sock: TcpSocket) => void,
) {
  if (!(this instanceof (TcpServer as any))) return new (TcpServer as any)(cfgOrHandler, handler);
  EventEmitter.call(this);

  this._bound = false;
  this._unrefed = false;
  this._closing = false;
  this._addr = null;
  this._peers = new Set();
  this.listening = false;
  this.maxConnections = undefined;

  let fn: ((s: TcpSocket) => void) | undefined;
  if (typeof cfgOrHandler === "function") fn = cfgOrHandler;
  else fn = handler;
  if (fn) this.on("connection", fn as EventHandler);
} as unknown as TcpServerConstructor;

Object.setPrototypeOf(TcpServer.prototype, EventEmitter.prototype);

/** What listen() can be given: (port, host, backlog, callback), with any of them left out, or an object. */
function listenArguments(args: unknown[]): BindOptions & { done?: () => void } {
  const last = args[args.length - 1];
  const done = typeof last === "function" ? (last as () => void) : undefined;
  const [first, second] = args;
  if (typeof first === "object" && first !== null) return { ...(first as BindOptions), done };
  return {
    port: typeof first === "function" ? undefined : (first as number | string | undefined),
    host: typeof second === "string" ? second : undefined,
    // (the callback doesn't have to be the last one)
    done: done ?? (args.find((arg) => typeof arg === "function") as (() => void) | undefined),
  };
}

TcpServer.prototype.listen = function listen(...args: unknown[]): any {
  const { port: wanted, host, signal, done } = listenArguments(args);
  if (this._bound) {
    throw nodeError(Error, "ERR_SERVER_ALREADY_LISTEN", "Listen method has been called more than once without closing.");
  }
  const [first] = args as any[];
  if (typeof first === "object" && first && !("port" in first) && !("path" in first)) {
    throw invalidArgValue("options", first, 'must have the property "port" or "path"');
  }
  // (a path, for a socket in the file system, gets a port as well)
  const isPath = first?.path !== undefined || (typeof first === "string" && Number.isNaN(Number(first)));
  let port = isPath ? 0 : Number(wanted ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw nodeError(RangeError, "ERR_SOCKET_BAD_PORT", `options.port should be >= 0 and < 65536. Received ${received(wanted)}.`);
  }
  requireSignal(signal, "options.signal");
  if (done) this.once("listening", done);

  const family = host && isIP(host) === 6 ? "IPv6" : "IPv4";
  const any = port === 0;
  this._bound = true;
  this.listening = true;
  do {
    if (any) port = PORT_RANGE.BASE + Math.floor(Math.random() * PORT_RANGE.RANGE);
    this._addr = { address: host || "0.0.0.0", family, port };
    if (this._claim(port)) break;
    if (any) continue;
    this._unbind();
    const address = host || "::";
    const error = nodeError(Error, "EADDRINUSE", `listen EADDRINUSE: address already in use ${address}:${port}`);
    Object.assign(error, { errno: -98, syscall: "listen", address, port });
    queueMicrotask(() => this.emit("error", error));
    return this;
  } while (any);

  // keep the loop alive while listening, released on close
  this._elHandle = getRegistry().register("TCPServerWrap");
  if (this._unrefed) this._elHandle.unref();
  if (signal) {
    if (signal.aborted) queueMicrotask(() => this.close());
    else this.once("close", onAbort(signal, () => this.close()));
  }
  queueMicrotask(() => {
    if (this._bound) this.emit("listening");
  });
  return this;
};

TcpServer.prototype._claim = function _claim(): boolean {
  return true;
};

TcpServer.prototype._unbind = function _unbind(): void {
  this._bound = false;
  this.listening = false;
  this._addr = null;
  (this._elHandle as Handle | null)?.close();
  this._elHandle = null;
};

TcpServer.prototype.address = function address(): NetAddress | null {
  return this._addr && { ...this._addr };
};

/** Takes no more connections. 'close' comes when those there are have ended. */
TcpServer.prototype.close = function close(cb?: (err?: Error) => void): any {
  if (typeof cb === "function") {
    this.once("close", this._bound ? cb : () => cb(nodeError(Error, "ERR_SERVER_NOT_RUNNING", "Server is not running.")));
  }
  if (this._bound) this._unbind();
  this._closing = true;
  this._closeIfIdle();
  return this;
};

TcpServer.prototype._closeIfIdle = function _closeIfIdle(): void {
  if (!this._closing || this._bound || this._peers.size > 0) return;
  this._closing = false;
  queueMicrotask(() => this.emit("close"));
};

TcpServer.prototype.closeAllConnections = function closeAllConnections(): void {
  for (const socket of [...this._peers]) socket.destroy();
};

TcpServer.prototype.getConnections = function getConnections(
  cb?: (err: Error | null, n: number) => void,
): any {
  if (typeof cb === "function") queueMicrotask(() => cb(null, this._peers.size));
  return this;
};

TcpServer.prototype.ref = function ref(): any {
  this._unrefed = false;
  (this._elHandle as Handle | null)?.ref();
  return this;
};

TcpServer.prototype.unref = function unref(): any {
  this._unrefed = true;
  (this._elHandle as Handle | null)?.unref();
  return this;
};

TcpServer.prototype._acceptConnection = function _acceptConnection(sock: TcpSocket): void {
  if (!this._bound) {
    sock.destroy();
    return;
  }
  this._addConnection(sock);
};

TcpServer.prototype._addConnection = function _addConnection(sock: TcpSocket): void {
  this._peers.add(sock);
  (sock as any).server = this;
  sock.on("close", () => {
    this._peers.delete(sock);
    this._closeIfIdle();
  });
  this.emit("connection", sock);
};

Object.defineProperty(TcpServer.prototype, asyncDisposeSymbol, {
  value(this: TcpServer): Promise<void> {
    return new Promise((resolve, reject) => this.close((error) => (error ? reject(error) : resolve())));
  },
  configurable: true,
  writable: true,
});


export function createServer(
  cfgOrHandler?: ServerConfig | ((sock: TcpSocket) => void),
  handler?: (sock: TcpSocket) => void,
): TcpServer {
  return new TcpServer(cfgOrHandler, handler);
}

export function createConnection(
  portOrOpts: number | { port: number; host?: string },
  hostOrCb?: string | (() => void),
  cb?: () => void,
): TcpSocket {
  return new TcpSocket().connect(portOrOpts, hostOrCb as string, cb);
}

export const connect = createConnection;

// (with a zone, such as %eth0, an IPv6 address is still one)
const BYTE = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const V4 = `(?:${BYTE}\\.){3}${BYTE}`;
const GROUP = "[\\da-fA-F]{1,4}";
const IPV4 = new RegExp(`^${V4}$`);
const IPV6 = new RegExp(
  "^(?:" +
    [
      `(?:${GROUP}:){7}(?:${GROUP}|:)`,
      `(?:${GROUP}:){6}(?:${V4}|:${GROUP}|:)`,
      // after so many groups there can be at most so many
      ...[5, 4, 3, 2, 1].map((n) => `(?:${GROUP}:){${n}}(?:(?::${GROUP}){0,${5 - n}}:${V4}|(?::${GROUP}){1,${7 - n}}|:)`),
      `:(?:(?::${GROUP}){0,5}:${V4}|(?::${GROUP}){1,7}|:)`,
    ].join("|") +
    ")(?:%[\\da-zA-Z.:-]+)?$",
);

export function isIP(addr: string): number {
  if (IPV4.test(addr)) return 4;
  return IPV6.test(addr) ? 6 : 0;
}
export function isIPv4(addr: string): boolean {
  return IPV4.test(addr);
}
export function isIPv6(addr: string): boolean {
  return IPV6.test(addr);
}

type IPFamily = 4 | 6;
interface ParsedIP {
  family: IPFamily;
  value: bigint;
}
interface SocketAddressLike {
  address: string;
  family?: string;
}
type BlockRule =
  | { kind: "address"; ip: ParsedIP; text: string }
  | { kind: "range"; start: ParsedIP; end: ParsedIP; text: string }
  | { kind: "subnet"; ip: ParsedIP; prefix: number; text: string };

function invalidArg(name: string, value: unknown): never {
  const e = new TypeError(
    `The argument '${name}' is invalid. Received ${JSON.stringify(value)}`,
  ) as TypeError & { code: string };
  e.code = "ERR_INVALID_ARG_VALUE";
  throw e;
}

function parseFamily(family: unknown): IPFamily {
  if (family === undefined || family === "ipv4" || family === "IPv4") return 4;
  if (family === "ipv6" || family === "IPv6") return 6;
  return invalidArg("family", family);
}

function parseIP(addr: string, family: IPFamily): ParsedIP | null {
  if (family === 4) {
    if (!isIPv4(addr)) return null;
    let value = 0n;
    for (const part of addr.split(".")) value = (value << 8n) | BigInt(part);
    return { family: 4, value };
  }
  if (!isIPv6(addr) || addr.includes("%")) return null;
  let text = addr;
  const v4Tail = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    const v4 = parseIP(v4Tail[1]!, 4)!.value;
    text =
      text.slice(0, -v4Tail[1]!.length) +
      (v4 >> 16n).toString(16) +
      ":" +
      (v4 & 0xffffn).toString(16);
  }
  const sides = text.split("::");
  const left = sides[0] ? sides[0].split(":") : [];
  const right = sides.length > 1 && sides[1] ? sides[1].split(":") : [];
  const fill = sides.length > 1 ? 8 - left.length - right.length : 0;
  const groups = [...left, ...new Array<string>(fill).fill("0"), ...right];
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt("0x" + g);
  return { family: 6, value };
}

// ::ffff:a.b.c.d is the IPv6 spelling of an IPv4 address; Node matches it
// against IPv4 rules too.
function mappedV4(ip: ParsedIP): ParsedIP | null {
  if (ip.family === 6 && ip.value >> 32n === 0xffffn) {
    return { family: 4, value: ip.value & 0xffffffffn };
  }
  return null;
}

function ruleMatches(rule: BlockRule, ip: ParsedIP): boolean {
  const ruleFamily = rule.kind === "range" ? rule.start.family : rule.ip.family;
  if (ruleFamily !== ip.family) return false;
  if (rule.kind === "address") return rule.ip.value === ip.value;
  if (rule.kind === "range") return ip.value >= rule.start.value && ip.value <= rule.end.value;
  const shift = BigInt(ip.family === 4 ? 32 : 128) - BigInt(rule.prefix);
  return rule.ip.value >> shift === ip.value >> shift;
}

const familyLabel = (family: IPFamily): string => (family === 4 ? "IPv4" : "IPv6");

// net.BlockList: Vite's host check and several dev servers construct one.
export class BlockList {
  private _rules: BlockRule[] = [];

  static isBlockList(value: unknown): value is BlockList {
    return value instanceof BlockList;
  }

  get rules(): string[] {
    return this._rules.map((r) => r.text).reverse(); // Node lists the newest rule first
  }

  addAddress(address: string | SocketAddressLike, family?: string): void {
    const { addr, fam } = this._input("address", address, family);
    const ip = parseIP(addr, fam) ?? invalidArg("address", address);
    this._rules.push({ kind: "address", ip, text: `Address: ${familyLabel(fam)} ${addr}` });
  }

  addRange(
    start: string | SocketAddressLike,
    end: string | SocketAddressLike,
    family?: string,
  ): void {
    const a = this._input("start", start, family);
    const b = this._input("end", end, family);
    const s = parseIP(a.addr, a.fam) ?? invalidArg("start", start);
    const e = parseIP(b.addr, a.fam) ?? invalidArg("end", end);
    if (s.value > e.value) invalidArg("start", start);
    this._rules.push({
      kind: "range",
      start: s,
      end: e,
      text: `Range: ${familyLabel(a.fam)} ${a.addr}-${b.addr}`,
    });
  }

  addSubnet(net: string | SocketAddressLike, prefix: number, family?: string): void {
    const { addr, fam } = this._input("network", net, family);
    const ip = parseIP(addr, fam) ?? invalidArg("network", net);
    const max = fam === 4 ? 32 : 128;
    if (typeof prefix !== "number" || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw outOfRange("prefix", `>= 0 && <= ${max}`, prefix);
    }
    this._rules.push({
      kind: "subnet",
      ip,
      prefix,
      text: `Subnet: ${familyLabel(fam)} ${addr}/${prefix}`,
    });
  }

  check(address: string | SocketAddressLike, family?: string): boolean {
    let input: { addr: string; fam: IPFamily };
    try {
      input = this._input("address", address, family);
    } catch {
      return false;
    }
    const ip = parseIP(input.addr, input.fam);
    if (!ip) return false;
    const mapped = mappedV4(ip);
    return this._rules.some(
      (r) => ruleMatches(r, ip) || (mapped !== null && ruleMatches(r, mapped)),
    );
  }

  private _input(
    name: string,
    value: string | SocketAddressLike,
    family?: string,
  ): { addr: string; fam: IPFamily } {
    if (value && typeof value === "object") {
      return { addr: String(value.address), fam: parseFamily(value.family) };
    }
    if (typeof value !== "string") invalidArg(name, value);
    return { addr: value, fam: parseFamily(family) };
  }
}

const IPV4_NUMBER = (value: bigint): string =>
  [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 255n)).join(".");

/** An address with its port, in one object that doesn't change. */
export class SocketAddress {
  #address: string;
  #port: number;
  #family: "ipv4" | "ipv6";
  #flowlabel: number;

  static isSocketAddress(value: unknown): value is SocketAddress {
    return typeof value === "object" && value !== null && #address in value;
  }

  /** From "1.2.3.4:80" or "[::1]:80"; undefined when it isn't that. */
  static parse(input: string): SocketAddress | undefined {
    requireString(input, "input");
    try {
      const { hostname, port } = new URL(`http://${input}`);
      return hostname.startsWith("[")
        ? new SocketAddress({ address: hostname.slice(1, -1), port: Number(port), family: "ipv6" })
        : new SocketAddress({ address: hostname, port: Number(port) });
    } catch {
      return undefined;
    }
  }

  constructor(options: { address?: string; port?: number; family?: string; flowlabel?: number } = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw invalidArgType("options", "of type object", options);
    }
    const { family: given = "ipv4" } = options;
    const family = typeof given?.toLowerCase === "function" ? given.toLowerCase() : given;
    if (family !== "ipv4" && family !== "ipv6") {
      throw nodeError(
        TypeError,
        "ERR_INVALID_ARG_VALUE",
        `The property 'options.family' is invalid. Received ${inspect(options.family)}`,
      );
    }
    const { address = family === "ipv4" ? "127.0.0.1" : "::", port = 0, flowlabel = 0 } = options;
    requireString(address, "options.address");
    requirePort(port, "options.port");
    requireInteger(flowlabel, "options.flowlabel", 0, 2 ** 32 - 1);
    const ip = parseIP(address, family === "ipv4" ? 4 : 6);
    if (!ip) throw nodeError(Error, "ERR_INVALID_ADDRESS", "Invalid socket address");
    this.#address = writeIP(ip);
    this.#port = Number(port);
    this.#family = family;
    this.#flowlabel = flowlabel;
  }

  get address(): string {
    return this.#address;
  }

  get port(): number {
    return this.#port;
  }

  get family(): "ipv4" | "ipv6" {
    return this.#family;
  }

  get flowlabel(): number {
    return this.#flowlabel;
  }

  toJSON(): { address: string; port: number; family: string; flowlabel: number } {
    return { address: this.#address, port: this.#port, family: this.#family, flowlabel: this.#flowlabel };
  }

  [Symbol.for("nodejs.util.inspect.custom")](depth: number, options: { depth?: number | null }): unknown {
    if (depth < 0) return this;
    return `SocketAddress ${inspect(this.toJSON(), { ...options, depth: options.depth == null ? null : options.depth - 1 })}`;
  }
}

// the shortest way to write it, as inet_ntop does
function shortIPv6(ip: ParsedIP): string {
  const mapped = mappedV4(ip);
  if (mapped) return `::ffff:${IPV4_NUMBER(mapped.value)}`;
  if (ip.value > 0xffffn && ip.value <= 0xffffffffn) return `::${IPV4_NUMBER(ip.value)}`;
  const hex = ip.value.toString(16).padStart(32, "0");
  return new URL(`http://[${hex.match(/..../g)!.join(":")}]`).hostname.slice(1, -1);
}

const writeIP = (ip: ParsedIP): string => (ip.family === 4 ? IPV4_NUMBER(ip.value) : shortIPv6(ip));

/** An IP address as Node writes it, undefined when it isn't one. */
export function canonicalIP(text: string): string | undefined {
  const ip = parseIP(text, 4) ?? parseIP(text, 6);
  return ip ? writeIP(ip) : undefined;
}

function requirePort(port: unknown, name: string): void {
  const number = typeof port === "number" || (typeof port === "string" && port.trim() !== "") ? Number(port) : NaN;
  if (!Number.isInteger(number) || number < 0 || number > 65535) {
    throw nodeError(RangeError, "ERR_SOCKET_BAD_PORT", `${name} should be >= 0 and < 65536. Received ${received(port)}.`);
  }
}

// Whether a connection tries all addresses of a host. The browser always does
// and has its own timing: these are only kept.
let autoSelectFamily = true;
let autoSelectFamilyTimeout = 250;

export function getDefaultAutoSelectFamily(): boolean {
  return autoSelectFamily;
}

export function setDefaultAutoSelectFamily(value: boolean): void {
  if (typeof value !== "boolean") throw invalidArgType("value", "of type boolean", value);
  autoSelectFamily = value;
}

export function getDefaultAutoSelectFamilyAttemptTimeout(): number {
  return autoSelectFamilyTimeout;
}

export function setDefaultAutoSelectFamilyAttemptTimeout(value: number): void {
  requireInteger(value, "value", 1, 2 ** 31 - 1);
  autoSelectFamilyTimeout = Math.max(value, 10);
}

withName("Socket", TcpSocket);
withName("Server", TcpServer);
export { TcpSocket as Socket, TcpSocket as Stream, TcpServer as Server };

export default {
  Socket: TcpSocket,
  Stream: TcpSocket,
  Server: TcpServer,
  BlockList,
  SocketAddress,
  getDefaultAutoSelectFamily,
  setDefaultAutoSelectFamily,
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
  createServer,
  createConnection,
  connect,
  isIP,
  isIPv4,
  isIPv6,
};
