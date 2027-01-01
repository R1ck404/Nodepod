// url.parse, url.format and url.resolve: the URL functions from before the
// URL class. Their many odd rules are those of Node's lib/url.js (see
// THIRD-PARTY-NOTICES.md), as programs depend on them.

import { nodeError, invalidArgType, requireString } from "../helpers/argument-errors.js";
import { escape, parse as parseQuery, stringify as stringifyQuery } from "./querystring.js";

type Query = string | Record<string, string | string[]> | null;

const both = (...protocols: string[]): Set<string> => new Set(protocols.flatMap((name) => [name, `${name}:`]));

// these keep characters that are escaped elsewhere
const unsafeProtocols = both("javascript");
// these never have a host
const hostlessProtocols = both("javascript");
// these always have a // part
const slashedProtocols = both("http", "https", "ftp", "gopher", "file", "ws", "wss");

const MAX_HOSTNAME = 255;
// Left in a hostname after it was turned into ASCII, these would make it
// another one. An IPv6 address may have brackets and colons.
const FORBIDDEN_IN_HOST = /[\0\t\n\r #%/:<>?@[\\\]^|]/;
const FORBIDDEN_IN_IPV6 = /[\0\t\n\r #%/<>?@\\^|]/;

const isIpv6 = (hostname: string): boolean => hostname.startsWith("[") && hostname.endsWith("]");

const invalidUrl = (input: string): TypeError =>
  Object.assign(nodeError(TypeError, "ERR_INVALID_URL", "Invalid URL"), { input });

/** "" for a name that can't be a hostname. */
function toAscii(hostname: string): string {
  if (/^[\0-\x7f]*$/.test(hostname) && !/(^|\.)xn--/.test(hostname)) return hostname;
  try {
    // a last part of another kind: one of digits makes it an IPv4 address
    return new globalThis.URL(`http://${hostname}.x`).hostname.slice(0, -2);
  } catch {
    return "";
  }
}

const isWhitespace = (code: number): boolean => code < 33 || code === 0xa0 || code === 0xfeff;

function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isWhitespace(text.charCodeAt(start))) start++;
  while (end > start && isWhitespace(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

const escapeUnsafe = (text: string): string =>
  text.replace(/[\t\n\r "'<>\\^`{|}]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);

/** Without the dots, and the folders they leave. What went above the root is in `up`. */
function resolveDots(segments: string[]): { path: string[]; up: number } {
  const path: string[] = [];
  let up = 0;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === ".") continue;
    if (segments[i] === "..") up++;
    else if (up > 0) up--;
    else path.unshift(segments[i]);
  }
  return { path, up };
}

export class Url {
  protocol: string | null = null;
  slashes: boolean | null = null;
  auth: string | null = null;
  host: string | null = null;
  port: string | null = null;
  hostname: string | null = null;
  hash: string | null = null;
  search: string | null = null;
  query: Query = null;
  pathname: string | null = null;
  path: string | null = null;
  href: string | null = null;

  parse(url: string, parseQueryString = false, slashesDenoteHost = false): this {
    requireString(url, "url");
    // backslashes before the query are slashes, as in browsers
    const split = url.search(/[?#]/);
    const before = split === -1 ? url : url.slice(0, split);
    let rest = trim(before.replaceAll("\\", "/") + url.slice(before.length));

    if (!slashesDenoteHost && !url.includes("#") && !before.includes("@")) {
      // only a path
      const simple = /^(\/\/?(?!\/)[^?\s]*)(\?[^\s]*)?$/.exec(rest);
      if (simple) {
        this.path = this.href = rest;
        this.pathname = simple[1];
        this.#setSearch(simple[2] ?? null, parseQueryString);
        return this;
      }
    }

    const given = /^[a-z0-9.+-]+:/i.exec(rest)?.[0];
    const protocol = given?.toLowerCase() ?? "";
    if (given) {
      this.protocol = protocol;
      rest = rest.slice(given.length);
    }
    const isHostless = hostlessProtocols.has(protocol);
    const slashes =
      (slashesDenoteHost || given !== undefined || /^\/\/[^@/]+@[^@/]+/.test(rest)) && rest.startsWith("//");
    if (slashes && !isHostless) {
      rest = rest.slice(2);
      this.slashes = true;
    }
    if (!isHostless && (slashes || (given && !slashedProtocols.has(given)))) rest = this.#takeHost(rest, url);

    if (!unsafeProtocols.has(protocol)) rest = escapeUnsafe(rest);

    const hashAt = rest.indexOf("#");
    if (hashAt !== -1) {
      this.hash = rest.slice(hashAt);
      rest = rest.slice(0, hashAt);
    }
    const searchAt = rest.indexOf("?");
    this.#setSearch(searchAt === -1 ? null : rest.slice(searchAt), parseQueryString);
    if (searchAt !== -1) rest = rest.slice(0, searchAt);
    if (rest !== "") this.pathname = rest;
    if (slashedProtocols.has(protocol) && this.hostname && !this.pathname) this.pathname = "/";
    if (this.pathname || this.search) this.path = (this.pathname ?? "") + (this.search ?? "");

    this.href = this.format();
    return this;
  }

  #setSearch(search: string | null, parseQueryString: boolean): void {
    this.search = search;
    const query = search === null ? null : search.slice(1);
    this.query = parseQueryString ? parseQuery(query ?? "") : query;
  }

  /** Reads [auth@]host from the start of `rest` and returns what follows. */
  #takeHost(rest: string, url: string): string {
    // the last @ before the path ends the auth part; the host goes on to the
    // first character it can't have
    let hostEnd = -1;
    let at = -1;
    for (let i = 0; i < rest.length; i++) {
      const char = rest[i];
      if (char === "\t" || char === "\n" || char === "\r") {
        rest = rest.slice(0, i) + rest.slice(i + 1);
        i--;
      } else if (char === "@") {
        at = i;
        hostEnd = -1;
      } else {
        if (hostEnd === -1 && " \"%';<>\\^`{|}#/?".includes(char)) hostEnd = i;
        if (char === "#" || char === "/" || char === "?") break;
      }
    }
    if (at !== -1) this.auth = decodeURIComponent(rest.slice(0, at));
    this.host = rest.slice(at + 1, hostEnd === -1 ? undefined : hostEnd);
    rest = hostEnd === -1 ? "" : rest.slice(hostEnd);

    this.parseHost();
    let hostname = this.hostname ?? "";
    const ipv6 = isIpv6(hostname);
    if (!ipv6) {
      // what isn't a port after all is part of the path
      const colon = hostname.indexOf(":");
      if (colon !== -1) {
        rest = `/${hostname.slice(colon)}${rest}`;
        hostname = hostname.slice(0, colon);
      }
    }
    hostname = hostname.length > MAX_HOSTNAME ? "" : hostname.toLowerCase();
    if (hostname !== "") {
      if (!ipv6) hostname = toAscii(hostname);
      if (hostname === "" || (ipv6 ? FORBIDDEN_IN_IPV6 : FORBIDDEN_IN_HOST).test(hostname)) throw invalidUrl(url);
    }
    this.host = hostname + (this.port ? `:${this.port}` : "");
    this.hostname = ipv6 ? hostname.slice(1, -1) : hostname;
    return ipv6 && !rest.startsWith("/") ? `/${rest}` : rest;
  }

  parseHost(): void {
    let host = this.host!;
    const port = /:[0-9]*$/.exec(host)?.[0];
    if (port) {
      if (port !== ":") this.port = port.slice(1);
      host = host.slice(0, -port.length);
    }
    if (host) this.hostname = host;
  }

  format(): string {
    const auth = this.auth ? `${escape(this.auth).replaceAll("%3A", ":")}@` : "";
    let protocol = this.protocol || "";
    if (protocol && !protocol.endsWith(":")) protocol += ":";

    let host = "";
    if (this.host) {
      host = auth + this.host;
    } else if (this.hostname) {
      host = auth + (this.hostname.includes(":") && !isIpv6(this.hostname) ? `[${this.hostname}]` : this.hostname);
      if (this.port) host += `:${this.port}`;
    }

    const query = this.query !== null && typeof this.query === "object" ? stringifyQuery(this.query) : "";
    let search = (this.search || (query && `?${query}`) || "").replaceAll("#", "%23");
    if (search && !search.startsWith("?")) search = `?${search}`;
    let hash = this.hash || "";
    if (hash && !hash.startsWith("#")) hash = `#${hash}`;
    let pathname = (this.pathname || "").replaceAll("#", "%23").replaceAll("?", "%3F");

    if (this.slashes || slashedProtocols.has(protocol)) {
      if (this.slashes || host) {
        if (pathname && !pathname.startsWith("/")) pathname = `/${pathname}`;
        host = `//${host}`;
      } else if (protocol.startsWith("file")) {
        host = "//";
      }
    }
    return protocol + host + pathname + search + hash;
  }

  resolve(relative: string): string {
    return this.resolveObject(parse(relative, false, true)).format();
  }

  resolveObject(target: string | Url): Url {
    const relative = typeof target === "string" ? new Url().parse(target, false, true) : target;
    const result = Object.assign(new Url(), this);
    result.hash = relative.hash;
    const done = (): Url => {
      result.href = result.format();
      return result;
    };
    const setPath = (): void => {
      if (result.pathname !== null || result.search !== null) result.path = (result.pathname || "") + (result.search || "");
    };
    if (relative.href === "") return done();

    // //host/path keeps the protocol
    if (relative.slashes && !relative.protocol) {
      const { protocol } = result;
      Object.assign(result, relative, { protocol });
      if (slashedProtocols.has(protocol ?? "") && result.hostname && !result.pathname) result.path = result.pathname = "/";
      return done();
    }

    if (relative.protocol && relative.protocol !== result.protocol) {
      if (!slashedProtocols.has(relative.protocol)) {
        Object.assign(result, relative);
        return done();
      }
      result.protocol = relative.protocol;
      result.pathname = relative.pathname;
      if (!relative.host && !/^file:?$/.test(relative.protocol) && !hostlessProtocols.has(relative.protocol)) {
        // it must have a host: the first part of the path
        const path = (relative.pathname || "").split("/");
        while (path.length && !(relative.host = path.shift()!));
        relative.host ||= "";
        relative.hostname ||= "";
        if (path[0] !== "") path.unshift("");
        if (path.length < 2) path.unshift("");
        result.pathname = path.join("/");
      }
      result.search = relative.search;
      result.query = relative.query;
      result.host = relative.host || "";
      result.auth = relative.auth;
      result.hostname = relative.hostname || relative.host;
      result.port = relative.port;
      if (result.pathname || result.search) result.path = (result.pathname || "") + (result.search || "");
      result.slashes ||= relative.slashes;
      return done();
    }

    const isRelativeAbsolute = !!(relative.host || relative.pathname?.startsWith("/"));
    const keepsRoot = isRelativeAbsolute || !!result.pathname?.startsWith("/") || !!(result.host && relative.pathname);
    let mustBeAbsolute = keepsRoot;
    let path = result.pathname ? result.pathname.split("/") : [];
    const relativePath = relative.pathname ? relative.pathname.split("/") : [];

    // In a URL without slashes (mailto:) a ".." can take the host away too:
    // it is the first part of the path until the end.
    const hostInPath = !!result.protocol && !slashedProtocols.has(result.protocol);
    const takeHostFromPath = (): void => {
      result.hostname = result.host = path.shift() ?? "";
      if (result.host.indexOf("@") > 0) {
        const parts = result.host.split("@");
        result.auth = parts[0];
        result.host = result.hostname = parts[1];
      }
    };
    if (hostInPath) {
      result.hostname = "";
      result.port = null;
      if (result.host) {
        if (path[0] === "") path[0] = result.host;
        else path.unshift(result.host);
      }
      result.host = "";
      if (relative.protocol) {
        relative.hostname = null;
        relative.port = null;
        result.auth = null;
        if (relative.host) {
          if (relativePath[0] === "") relativePath[0] = relative.host;
          else relativePath.unshift(relative.host);
        }
        relative.host = null;
      }
      mustBeAbsolute &&= relativePath[0] === "" || path[0] === "";
    }

    if (isRelativeAbsolute) {
      if (relative.host || relative.host === "") {
        if (result.host !== relative.host) result.auth = null;
        result.host = relative.host;
        result.port = relative.port;
      }
      if (relative.hostname || relative.hostname === "") {
        if (result.hostname !== relative.hostname) result.auth = null;
        result.hostname = relative.hostname;
      }
      result.search = relative.search;
      result.query = relative.query;
      path = relativePath;
    } else if (relativePath.length) {
      // the last part of the path is the file it is relative to
      path = [...path.slice(0, -1), ...relativePath];
      result.search = relative.search;
      result.query = relative.query;
    } else if (relative.search !== null && relative.search !== undefined) {
      if (hostInPath) takeHostFromPath();
      result.search = relative.search;
      result.query = relative.query;
      setPath();
      return done();
    }

    if (!path.length) {
      result.pathname = null;
      result.path = result.search ? `/${result.search}` : null;
      return done();
    }

    const last = path[path.length - 1];
    const endsInSlash =
      last === "" || ((last === "." || last === "..") && !!(result.host || relative.host || path.length > 1));
    const resolved = resolveDots(path);
    path = resolved.path;
    if (!mustBeAbsolute && !keepsRoot) {
      for (let i = 0; i < resolved.up; i++) path.unshift("..");
    }
    if (mustBeAbsolute && path[0] !== "" && !path[0]?.startsWith("/")) path.unshift("");
    if (endsInSlash && !path.join("/").endsWith("/")) path.push("");
    const isAbsolute = path[0] === "" || !!path[0]?.startsWith("/");

    if (hostInPath) {
      if (isAbsolute) result.hostname = result.host = "";
      else takeHostFromPath();
    }
    if ((mustBeAbsolute || (result.host && path.length)) && !isAbsolute) path.unshift("");

    if (path.length) {
      result.pathname = path.join("/");
    } else {
      result.pathname = null;
      result.path = null;
    }
    setPath();
    result.auth = relative.auth || result.auth;
    result.slashes ||= relative.slashes;
    return done();
  }
}

export function parse(url: string | Url, parseQueryString?: boolean, slashesDenoteHost?: boolean): Url {
  return url instanceof Url ? url : new Url().parse(url, parseQueryString, slashesDenoteHost);
}

export interface FormatOptions {
  auth?: boolean;
  fragment?: boolean;
  search?: boolean;
  unicode?: boolean;
}

/** url.format() of a URL: `toUnicode` is used for `unicode: true`. */
function formatUrl(url: globalThis.URL, options: FormatOptions | undefined, toUnicode: (domain: string) => string): string {
  if (options !== undefined && (options === null || typeof options !== "object")) {
    throw invalidArgType("options", "of type object", options);
  }
  const on = (value: unknown, otherwise: boolean): boolean => (value == null ? otherwise : Boolean(value));
  const copy = new globalThis.URL(url.href);
  if (!on(options?.fragment, true)) copy.hash = "";
  if (!on(options?.search, true)) copy.search = "";
  if (!on(options?.auth, true)) copy.username = copy.password = "";
  if (!on(options?.unicode, false) || !copy.hostname) return copy.href;
  const end = copy.href.indexOf(copy.hostname, copy.protocol.length);
  return copy.href.slice(0, end) + toUnicode(copy.hostname) + copy.href.slice(end + copy.hostname.length);
}

export const makeFormat =
  (toUnicode: (domain: string) => string) =>
  (urlObject: string | object, options?: FormatOptions): string => {
    if (typeof urlObject === "string") return parse(urlObject).format();
    if (typeof urlObject !== "object" || urlObject === null) {
      throw invalidArgType("urlObject", "one of type object or string", urlObject);
    }
    if (urlObject instanceof globalThis.URL) return formatUrl(urlObject, options, toUnicode);
    return Url.prototype.format.call(urlObject);
  };

export function resolve(source: string, relative: string): string {
  return parse(source, false, true).resolve(relative);
}

export function resolveObject(source: string, relative: string): Url | string {
  if (!source) return relative;
  return parse(source, false, true).resolveObject(relative);
}
