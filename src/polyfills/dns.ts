// dns: questions go to Cloudflare over HTTPS, as a browser can't send a DNS
// packet. What a server can't be asked that way fails with Node's error.

import { withName } from "../helpers/class-names.js";
import {
  invalidArgType,
  nodeError,
  requireFunction,
  requireInteger,
  requireString,
} from "../helpers/argument-errors.js";
import { MOCK_OS } from "../constants/config.js";
import { inspect } from "./inspect.js";
import { isIP } from "./net.js";

const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

const ERROR_CODES = {
  NODATA: "ENODATA",
  FORMERR: "EFORMERR",
  SERVFAIL: "ESERVFAIL",
  NOTFOUND: "ENOTFOUND",
  NOTIMP: "ENOTIMP",
  REFUSED: "EREFUSED",
  BADQUERY: "EBADQUERY",
  BADNAME: "EBADNAME",
  BADFAMILY: "EBADFAMILY",
  BADRESP: "EBADRESP",
  CONNREFUSED: "ECONNREFUSED",
  TIMEOUT: "ETIMEOUT",
  EOF: "EOF",
  FILE: "EFILE",
  NOMEM: "ENOMEM",
  DESTRUCTION: "EDESTRUCTION",
  BADSTR: "EBADSTR",
  BADFLAGS: "EBADFLAGS",
  NONAME: "ENONAME",
  BADHINTS: "EBADHINTS",
  NOTINITIALIZED: "ENOTINITIALIZED",
  LOADIPHLPAPI: "ELOADIPHLPAPI",
  ADDRGETNETWORKPARAMS: "EADDRGETNETWORKPARAMS",
  CANCELLED: "ECANCELLED",
} as const;

export const {
  NODATA, FORMERR, SERVFAIL, NOTFOUND, NOTIMP, REFUSED, BADQUERY, BADNAME, BADFAMILY, BADRESP, CONNREFUSED, TIMEOUT,
  EOF, FILE, NOMEM, DESTRUCTION, BADSTR, BADFLAGS, NONAME, BADHINTS, NOTINITIALIZED, LOADIPHLPAPI,
  ADDRGETNETWORKPARAMS, CANCELLED,
} = ERROR_CODES;

// what the answer's status means (RFC 1035)
const STATUS_CODES: Record<number, string> = { 1: FORMERR, 2: SERVFAIL, 3: NOTFOUND, 4: NOTIMP, 5: REFUSED };

export interface DnsError extends Error {
  code: string;
  errno: number | undefined;
  syscall: string;
  hostname: string;
}

function dnsError(code: string, syscall: string, hostname: string, errno?: number): DnsError {
  return Object.assign(new Error(`${syscall} ${code} ${hostname}`), { errno, code, syscall, hostname });
}

function invalidValue(name: string, value: unknown): TypeError {
  return nodeError(TypeError, "ERR_INVALID_ARG_VALUE", `The argument '${name}' is invalid. Received ${inspect(value)}`);
}

// ---------------------------------------------------------------------------
// asking
// ---------------------------------------------------------------------------

interface Answer {
  type: number;
  TTL: number;
  data: string;
}

const withoutDot = (name: string): string => name.replace(/\.$/, "");

/** The words of a record; a quoted one can hold spaces, and \" or \065. */
function words(data: string): string[] {
  return Array.from(data.matchAll(/"((?:[^"\\]|\\.)*)"|[^\s"]+/gs), ([word, quoted]) =>
    quoted === undefined
      ? word
      : quoted.replace(/\\(\d{3}|.)/gs, (_found, escaped: string) =>
          escaped.length === 3 ? String.fromCharCode(Number(escaped)) : escaped,
        ),
  );
}

interface RecordKind {
  type: number;
  /** what Node calls the question in an error */
  syscall: string;
  read(data: string): unknown;
}

const plainName = (type: number, syscall: string): RecordKind => ({ type, syscall, read: withoutDot });

const KINDS = {
  A: { type: 1, syscall: "queryA", read: (data) => data },
  AAAA: { type: 28, syscall: "queryAaaa", read: (data) => data },
  CNAME: plainName(5, "queryCname"),
  NS: plainName(2, "queryNs"),
  PTR: plainName(12, "queryPtr"),
  TXT: { type: 16, syscall: "queryTxt", read: words },
  MX: {
    type: 15,
    syscall: "queryMx",
    read(data) {
      const [priority, exchange] = words(data);
      return { exchange: withoutDot(exchange), priority: Number(priority) };
    },
  },
  SRV: {
    type: 33,
    syscall: "querySrv",
    read(data) {
      const [priority, weight, port, name] = words(data);
      return { name: withoutDot(name), port: Number(port), priority: Number(priority), weight: Number(weight) };
    },
  },
  SOA: {
    type: 6,
    syscall: "querySoa",
    read(data) {
      const [nsname, hostmaster, serial, refresh, retry, expire, minttl] = words(data);
      return {
        nsname: withoutDot(nsname),
        hostmaster: withoutDot(hostmaster),
        serial: Number(serial),
        refresh: Number(refresh),
        retry: Number(retry),
        expire: Number(expire),
        minttl: Number(minttl),
      };
    },
  },
  CAA: {
    type: 257,
    syscall: "queryCaa",
    read(data) {
      const [critical, tag, value] = words(data);
      return { critical: Number(critical), [tag]: value };
    },
  },
  NAPTR: {
    type: 35,
    syscall: "queryNaptr",
    read(data) {
      const [order, preference, flags, service, regexp, replacement] = words(data);
      return {
        flags,
        service,
        regexp,
        replacement: withoutDot(replacement),
        order: Number(order),
        preference: Number(preference),
      };
    },
  },
  TLSA: {
    type: 52,
    syscall: "queryTlsa",
    read(data) {
      const [certUsage, selector, match, ...hex] = words(data.replace(/[()]/g, " "));
      const bytes = Uint8Array.from(hex.join("").match(/../g) ?? [], (pair) => parseInt(pair, 16));
      return {
        certUsage: Number(certUsage),
        selector: Number(selector),
        match: Number(match),
        data: bytes.buffer,
      };
    },
  },
} satisfies Record<string, RecordKind>;
type RecordName = keyof typeof KINDS;

const ANY: RecordKind = { type: 255, syscall: "queryAny", read: (data) => data };

/** All that has to do with `name`: also the CNAMEs on the way to it. */
async function ask(name: string, kind: RecordKind, syscall: string, signal?: AbortSignal): Promise<Answer[]> {
  let answer: { Status?: number; Answer?: Answer[] };
  try {
    const response = await fetch(`${DOH_ENDPOINT}?name=${encodeURIComponent(name)}&type=${kind.type}`, {
      headers: { accept: "application/dns-json" },
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    answer = await response.json();
  } catch {
    throw dnsError(signal?.aborted ? CANCELLED : CONNREFUSED, syscall, name);
  }
  if (answer.Status) throw dnsError(STATUS_CODES[answer.Status] ?? BADRESP, syscall, name);
  return answer.Answer ?? [];
}

const LOCAL: Partial<Record<RecordName, string>> = { A: "127.0.0.1", AAAA: "::1" };
const isThisMachine = (name: string): boolean =>
  /^localhost\.?$|\.localhost\.?$/i.test(name) || name === MOCK_OS.HOSTNAME;

async function query(name: string, type: RecordName, ttl: boolean, signal?: AbortSignal): Promise<unknown> {
  const kind: RecordKind = KINDS[type];
  const local = LOCAL[type];
  const records =
    local && isThisMachine(name) ? [{ type: kind.type, TTL: 0, data: local }] : await ask(name, kind, kind.syscall, signal);
  const wanted = records.filter((record) => record.type === kind.type);
  // (only a CNAME, which leads nowhere, is an empty answer in Node)
  if (wanted.length === 0 && (records.length === 0 || local || type === "SOA")) throw dnsError(NODATA, kind.syscall, name);
  const read = wanted.map((record) => kind.read(record.data));
  if (type === "SOA") return read[0];
  return ttl ? read.map((address, i) => ({ address, ttl: wanted[i].TTL })) : read;
}

async function queryAny(name: string, signal?: AbortSignal): Promise<unknown> {
  const found: unknown[] = [];
  for (const record of await ask(name, ANY, ANY.syscall, signal)) {
    const type = (Object.keys(KINDS) as RecordName[]).find((one) => KINDS[one].type === record.type);
    if (!type) continue;
    const value = KINDS[type].read(record.data);
    if (type === "A" || type === "AAAA") found.push({ address: value, ttl: record.TTL, type });
    else if (type === "TXT") found.push({ entries: value, type });
    else if (typeof value === "string") found.push({ value, type });
    else found.push({ ...(value as object), type });
  }
  if (found.length === 0) throw dnsError(NODATA, ANY.syscall, name);
  return found;
}

/** The name under which the host of an address is found. */
function reverseName(ip: string, family: number): string {
  if (family === 4) return `${ip.split(".").reverse().join(".")}.in-addr.arpa`;
  const host = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1);
  const [left, right] = host.split("::").map((side) => (side ? side.split(":") : []));
  const groups = right ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${[...groups.map((group) => group.padStart(4, "0")).join("")].reverse().join(".")}.ip6.arpa`;
}

const isLoopback = (ip: string): boolean => ip.startsWith("127.") || ip === "::1";

async function hostNames(ip: string, family: number, syscall: string, signal?: AbortSignal): Promise<string[]> {
  if (isLoopback(ip)) return ["localhost"];
  let records: Answer[];
  try {
    records = await ask(reverseName(ip, family), KINDS.PTR, syscall, signal);
  } catch (error) {
    throw dnsError((error as DnsError).code, syscall, ip);
  }
  const names = records.filter((record) => record.type === KINDS.PTR.type).map((record) => withoutDot(record.data));
  if (names.length === 0) throw dnsError(NOTFOUND, syscall, ip);
  return names;
}

// ---------------------------------------------------------------------------
// dns.lookup: what connecting to a host uses
// ---------------------------------------------------------------------------

export const ADDRCONFIG = 32;
export const ALL = 16;
export const V4MAPPED = 8;

const ORDERS = ["verbatim", "ipv4first", "ipv6first"] as const;
type Order = (typeof ORDERS)[number];
let defaultOrder: Order = "verbatim";

function requireOrder(value: unknown, name: string): asserts value is Order {
  if (!ORDERS.includes(value as Order)) {
    const what = name.includes(".") ? "property" : "argument";
    throw nodeError(
      TypeError,
      "ERR_INVALID_ARG_VALUE",
      `The ${what} '${name}' must be one of: ${ORDERS.map((order) => `'${order}'`).join(", ")}. Received ${inspect(value)}`,
    );
  }
}

export function setDefaultResultOrder(order: Order): void {
  requireOrder(order, "dnsOrder");
  defaultOrder = order;
}

export function getDefaultResultOrder(): Order {
  return defaultOrder;
}

export interface LookupAddress {
  address: string;
  family: number;
}

export interface LookupOptions {
  family?: number | "IPv4" | "IPv6";
  hints?: number;
  all?: boolean;
  order?: Order;
  verbatim?: boolean;
}

interface LookupPlan {
  family: number;
  all: boolean;
  order: Order;
}

function readLookupOptions(options: LookupOptions | number | undefined | null): LookupPlan {
  const plan: LookupPlan = { family: 0, all: false, order: defaultOrder };
  const requireFamily = (family: unknown, name: string) => {
    if (family !== 0 && family !== 4 && family !== 6) {
      const what = name.includes(".") ? "property" : "argument";
      throw nodeError(TypeError, "ERR_INVALID_ARG_VALUE", `The ${what} '${name}' must be one of: 0, 4, 6. Received ${inspect(family)}`);
    }
    plan.family = family;
  };
  if (typeof options === "number") {
    requireFamily(options, "family");
    return plan;
  }
  if (options == null) return plan;
  const { family, hints, all, verbatim, order } = options;
  if (hints != null) {
    if (typeof hints !== "number") throw invalidArgType("options.hints", "of type number", hints);
    if ((hints & ~(ADDRCONFIG | ALL | V4MAPPED)) !== 0) throw invalidValue("hints", hints);
  }
  if (family != null) requireFamily(family === "IPv4" ? 4 : family === "IPv6" ? 6 : family, "options.family");
  if (all != null) {
    if (typeof all !== "boolean") throw invalidArgType("options.all", "of type boolean", all);
    plan.all = all;
  }
  if (verbatim != null) {
    if (typeof verbatim !== "boolean") throw invalidArgType("options.verbatim", "of type boolean", verbatim);
    plan.order = verbatim ? "verbatim" : "ipv4first";
  }
  if (order != null) {
    requireOrder(order, "options.order");
    plan.order = order;
  }
  return plan;
}

async function findAddresses(hostname: string, { family, all, order }: LookupPlan): Promise<LookupAddress[]> {
  const given = isIP(hostname);
  if (given) return [{ address: hostname, family: given }];
  if (isThisMachine(hostname)) {
    return [family === 6 ? { address: "::1", family: 6 } : { address: "127.0.0.1", family: 4 }];
  }
  const addresses = async (type: "A" | "AAAA"): Promise<LookupAddress[]> =>
    ((await query(hostname, type, false)) as string[]).map((address) => ({ address, family: type === "A" ? 4 : 6 }));
  const types: Array<"A" | "AAAA"> =
    family === 4 ? ["A"] : family === 6 ? ["AAAA"] : order === "ipv6first" ? ["AAAA", "A"] : ["A", "AAAA"];

  const found: LookupAddress[] = [];
  let failure: DnsError | undefined;
  // both kinds only when both are asked for, or the first one isn't there
  const answers = all ? types.map(addresses) : undefined;
  answers?.forEach((answer) => answer.catch(() => {}));
  for (let i = 0; i < types.length && (all || found.length === 0); i++) {
    try {
      found.push(...(await (answers ? answers[i] : addresses(types[i]))));
    } catch (error) {
      failure ??= error as DnsError;
    }
  }
  if (found.length > 0) return found;
  // (without an answer it may be there later; the numbers are those of libuv)
  throw failure!.code === CONNREFUSED
    ? dnsError("EAI_AGAIN", "getaddrinfo", hostname, -3001)
    : dnsError(NOTFOUND, "getaddrinfo", hostname, -3008);
}

type LookupCallback = (error: Error | null, address?: any, family?: number) => void;

// a callback that throws ends the program, as it does in Node
function settle(promise: Promise<unknown>, callback: (error: Error | null, ...values: any[]) => void, spread = (value: unknown) => [value]): void {
  const later = (run: () => void) => globalThis.process.nextTick(run);
  promise.then(
    (value) => later(() => callback(null, ...spread(value))),
    (error) => later(() => callback(error)),
  );
}

export function lookup(
  hostname: string,
  options: LookupOptions | number | LookupCallback | undefined,
  callback?: LookupCallback,
): object {
  if (hostname) requireString(hostname, "hostname");
  let done = callback;
  let given = options as LookupOptions | number | undefined;
  if (typeof options === "function") {
    done = options;
    given = undefined;
  } else if (options !== undefined && typeof options !== "object" && typeof options !== "number") {
    requireFunction(arguments.length === 2 ? options : callback, "callback");
    throw invalidArgType("options", "of type object or integer", options);
  }
  requireFunction(done, "callback");
  const plan = readLookupOptions(given);
  const answer = hostname ? findAddresses(hostname, plan) : Promise.resolve([]);
  settle(answer, done, (value) => {
    const found = value as LookupAddress[];
    if (plan.all) return [found];
    return found.length > 0 ? [found[0].address, found[0].family] : [null, plan.family === 6 ? 6 : 4];
  });
  return {};
}

// the ports of /etc/services that programs ask for
const SERVICES: Record<number, string> = {
  21: "ftp", 22: "ssh", 23: "telnet", 25: "smtp", 53: "domain", 80: "http", 110: "pop3", 123: "ntp", 143: "imap2",
  389: "ldap", 443: "https", 465: "submissions", 587: "submission", 636: "ldaps", 993: "imaps", 995: "pop3s",
  1433: "ms-sql-s", 3306: "mysql", 5432: "postgresql", 5672: "amqp", 6379: "redis", 8080: "http-alt",
};

function findService(address: string, port: number): Promise<{ hostname: string; service: string }> {
  const family = isIP(address);
  if (family === 0) throw invalidValue("address", address);
  const number = typeof port === "string" && /^\s*\d+\s*$/.test(port) ? Number(port) : port;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 0 || number > 65535) {
    throw nodeError(
      RangeError,
      "ERR_SOCKET_BAD_PORT",
      `Port should be >= 0 and < 65536. Received ${invalidArgType("", "", port).message.replace(/^.*Received /s, "")}.`,
    );
  }
  return hostNames(address, family, "getnameinfo").then(
    ([hostname]) => ({ hostname, service: SERVICES[number] ?? String(number) }),
    (error) => {
      throw dnsError((error as DnsError).code, "getnameinfo", address, -3008);
    },
  );
}

export function lookupService(
  address: string,
  port: number,
  callback: (error: Error | null, hostname?: string, service?: string) => void,
): object {
  if (arguments.length !== 3) {
    throw nodeError(TypeError, "ERR_MISSING_ARGS", 'The "address", "port", and "callback" arguments must be specified');
  }
  requireFunction(callback, "callback");
  settle(findService(address, port), callback, (value) => {
    const { hostname, service } = value as { hostname: string; service: string };
    return [hostname, service];
  });
  return {};
}

// ---------------------------------------------------------------------------
// resolvers
// ---------------------------------------------------------------------------

/** "1.2.3.4", "[::1]:53", "1.2.3.4:54": as Node gives them back. */
function readServer(server: unknown, index: number): string {
  requireString(server, `servers[${index}]`);
  if (isIP(server)) return server;
  const [, host, port = "53"] = /^\[([^[\]]*)\](?::(\d+))?$/.exec(server) ?? /^(.+?)(?::(\d+))?$/.exec(server) ?? [];
  const family = host ? isIP(host) : 0;
  if (family === 0) throw nodeError(TypeError, "ERR_INVALID_IP_ADDRESS", `Invalid IP address: ${server}`);
  return Number(port) === 53 ? host : `${family === 6 ? `[${host}]` : host}:${Number(port)}`;
}

/** What is the same with callbacks and with promises. */
class ResolverBase {
  #servers = ["1.1.1.1", "1.0.0.1"];
  #pending = new AbortController();

  constructor(options?: { timeout?: number; tries?: number; maxTimeout?: number }) {
    const { timeout = -1, tries = 4, maxTimeout = 0 } = { ...options };
    requireInteger(timeout, "options.timeout", -1, 2 ** 31 - 1);
    requireInteger(tries, "options.tries", 1, 2 ** 31 - 1);
    requireInteger(maxTimeout, "options.maxTimeout", 0, 2 ** 32 - 1);
  }

  /** Questions that have no answer yet fail with ECANCELLED. */
  cancel(): void {
    this.#pending.abort();
    this.#pending = new AbortController();
  }

  getServers(): string[] {
    return [...this.#servers];
  }

  // (kept and given back: every question goes to Cloudflare)
  setServers(servers: readonly string[]): void {
    if (!Array.isArray(servers)) throw invalidArgType("servers", "an instance of Array", servers);
    this.#servers = servers.map(readServer);
  }

  setLocalAddress(ipv4: string, ipv6?: string): void {
    requireString(ipv4, "ipv4");
    if (ipv6 !== undefined) requireString(ipv6, "ipv6");
  }

  /** @internal */
  _ask(type: RecordName | "ANY", name: unknown, options?: { ttl?: boolean }): Promise<unknown> {
    requireString(name, "name");
    const { signal } = this.#pending;
    return type === "ANY" ? queryAny(name, signal) : query(name, type, !!options?.ttl, signal);
  }

  /** @internal */
  _reverse(ip: unknown): Promise<string[]> {
    requireString(ip, "name");
    const family = isIP(ip);
    if (family === 0) throw dnsError("EINVAL", "getHostByAddr", ip, -22);
    return hostNames(ip, family, "getHostByAddr", this.#pending.signal);
  }
}

const METHODS = {
  resolveAny: "ANY",
  resolve4: "A",
  resolve6: "AAAA",
  resolveCaa: "CAA",
  resolveCname: "CNAME",
  resolveMx: "MX",
  resolveNs: "NS",
  resolveTlsa: "TLSA",
  resolveTxt: "TXT",
  resolveSrv: "SRV",
  resolvePtr: "PTR",
  resolveNaptr: "NAPTR",
  resolveSoa: "SOA",
} as const;
type Method = keyof typeof METHODS;

function requireRecordType(type: unknown): RecordName | "ANY" {
  if (type !== "ANY" && !(typeof type === "string" && Object.hasOwn(KINDS, type))) throw invalidValue("rrtype", type);
  return type as RecordName | "ANY";
}

type Callback = (error: Error | null, records?: any) => void;
type Query = {
  (name: string, callback: Callback): object;
  (name: string, options: { ttl?: boolean }, callback: Callback): object;
};
interface CallbackMethods extends Record<Method, Query> {
  resolve(name: string, callback: Callback): object;
  resolve(name: string, type: string, callback: Callback): object;
  reverse(ip: string, callback: Callback): object;
}

export class Resolver extends ResolverBase {
  resolve(name: string, type: string | Callback, callback?: Callback): object {
    if (typeof type !== "string" && typeof type !== "function") throw invalidArgType("rrtype", "of type string", type);
    const done = typeof type === "function" ? type : callback;
    const wanted = typeof type === "function" ? "A" : requireRecordType(type);
    requireString(name, "name");
    requireFunction(done, "callback");
    settle(this._ask(wanted, name), done);
    return {};
  }

  reverse(ip: string, callback: Callback): object {
    requireString(ip, "name");
    requireFunction(callback, "callback");
    settle(this._reverse(ip), callback);
    return {};
  }
}
export interface Resolver extends CallbackMethods {}

type PromiseQuery = (name: string, options?: { ttl?: boolean }) => Promise<any>;
class PromiseResolver extends ResolverBase {
  // (these throw at once for a wrong argument, as Node's do)
  resolve(name: string, type?: string): Promise<any> {
    requireString(name, "name");
    return this._ask(type === undefined ? "A" : requireRecordType(type), name);
  }

  reverse(ip: string): Promise<string[]> {
    requireString(ip, "name");
    return Promise.resolve().then(() => this._reverse(ip));
  }
}
interface PromiseResolver extends Record<Method, PromiseQuery> {}

for (const [method, type] of Object.entries(METHODS) as Array<[Method, RecordName | "ANY"]>) {
  const { syscall } = type === "ANY" ? ANY : KINDS[type];
  const query = function (this: Resolver, name: string, ...rest: unknown[]): object {
    const callback = rest.length > 1 ? rest[1] : rest[0];
    requireString(name, "name");
    requireFunction(callback, "callback");
    settle(this._ask(type, name, rest.length > 1 ? (rest[0] as { ttl?: boolean }) : undefined), callback);
    return {};
  };
  Resolver.prototype[method] = withName(syscall, query) as Query;
  PromiseResolver.prototype[method] = withName(syscall, function (this: PromiseResolver, name: string, options?: { ttl?: boolean }) {
    return this._ask(type, name, options);
  });
}
withName("Resolver", Resolver);
withName("Resolver", PromiseResolver);

// dns.resolve() and the others belong to one resolver, which callbacks and
// promises share
const shared = new Resolver();
const sharedPromises = new PromiseResolver();

export const {
  resolve, resolveAny, resolve4, resolve6, resolveCaa, resolveCname, resolveMx, resolveNs, resolveTlsa, resolveTxt,
  resolveSrv, resolvePtr, resolveNaptr, resolveSoa, reverse,
} = bound(shared);

/** Its methods, to be called on their own. */
function bound<T extends Resolver | PromiseResolver>(resolver: T): Pick<T, Method | "resolve" | "reverse"> {
  const out = {} as Record<string, unknown>;
  for (const name of ["resolve", ...Object.keys(METHODS), "reverse"]) {
    const method = (resolver as unknown as Record<string, Function>)[name];
    out[name] = withName(name === "resolve" ? "bound resolve" : `bound ${method.name}`, method.bind(resolver));
  }
  return out as Pick<T, Method | "resolve" | "reverse">;
}

export function getServers(): string[] {
  return shared.getServers();
}

export function setServers(servers: readonly string[]): void {
  shared.setServers(servers);
}

export const promises = {
  lookup(hostname: string, options?: LookupOptions | number): Promise<any> {
    if (hostname) requireString(hostname, "hostname");
    if (options != null && typeof options !== "object" && typeof options !== "number") {
      throw invalidArgType("options", "of type object or integer", options);
    }
    const plan = readLookupOptions(options);
    if (!hostname) return Promise.resolve(plan.all ? [] : { address: null, family: plan.family === 6 ? 6 : 4 });
    return findAddresses(hostname, plan).then((found) => (plan.all ? found : found[0]));
  },
  lookupService(address: string, port: number): Promise<{ hostname: string; service: string }> {
    if (arguments.length !== 2) {
      throw nodeError(TypeError, "ERR_MISSING_ARGS", 'The "address" and "port" arguments must be specified');
    }
    return findService(address, port);
  },
  Resolver: PromiseResolver,
  getDefaultResultOrder,
  setDefaultResultOrder,
  setServers,
  getServers,
  ...ERROR_CODES,
  ...bound(sharedPromises),
};

export default {
  lookup,
  lookupService,
  Resolver,
  getDefaultResultOrder,
  setDefaultResultOrder,
  setServers,
  getServers,
  ADDRCONFIG,
  ALL,
  V4MAPPED,
  ...ERROR_CODES,
  ...bound(shared),
  promises,
};
