// URL module: the WHATWG URL class, file URLs, and the legacy parse/format/resolve
import { invalidArgType } from "../helpers/argument-errors.js";
import { Buffer } from "./buffer.js";
import { type FormatOptions, makeFormat, parse, resolve, resolveObject, Url } from "./legacy-url.js";
import { toUnicode } from "./punycode.js";

export { parse, resolve, resolveObject, Url };

function hasScheme(raw: string): boolean {
  // Absolute URL with a scheme (http:, https:, file:, etc.)
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
}

// Chromium reads a file: URL without `//` (`"file:" + __filename`, as zx's
// cli builds its own URL) as naming a host: file:/home/a -> file://home/a.
// node, per WHATWG, keeps it all path: file:///home/a.
export function toNodeFileUrl<T>(input: T): T | string {
  if (typeof input !== "string") return input;
  // Chromium on Windows treats file:////workspace/... as a UNC host and
  // drops /workspace from pathname. Guest paths are POSIX, so retain that
  // segment by canonicalizing redundant leading slashes before parsing.
  if (/^file:\/{4,}/i.test(input)) return input.replace(/^file:\/{4,}/i, "file:///");
  const m = /^file:(?!\/\/)\/?/i.exec(input);
  return m ? "file:///" + input.slice(m[0].length) : input;
}

// The native browser URL, parsing file: URLs like node, and URLSearchParams
export class URL extends globalThis.URL {
  constructor(url: string | globalThis.URL, base?: string | globalThis.URL) {
    super(toNodeFileUrl(url), toNodeFileUrl(base));
  }
}
export const URLSearchParams = globalThis.URLSearchParams;

function throwInvalidUrlScheme(protocol: string): never {
  const err = new TypeError(
    `The URL must be of scheme file: got ${protocol}`,
  ) as TypeError & { code: string };
  err.code = "ERR_INVALID_URL_SCHEME";
  throw err;
}

export function fileURLToPath(input: string | URL): string {
  if (typeof input === "string") {
    // Bare filesystem path — return as-is
    if (input.startsWith("/") && !hasScheme(input)) return input;
    try {
      const urlObj = new URL(input);
      if (urlObj.protocol !== "file:") {
        throwInvalidUrlScheme(urlObj.protocol);
      }
      return decodeURIComponent(urlObj.pathname);
    } catch (e) {
      if ((e as { code?: string }).code === "ERR_INVALID_URL_SCHEME") throw e;
      // Not a valid URL at all — return as-is
      return input;
    }
  }
  if (input.protocol !== "file:") {
    throwInvalidUrlScheme(input.protocol);
  }
  return decodeURIComponent(input.pathname);
}

export function pathToFileURL(fsPath: string): URL {
  // already a file:// URL, don't double-prefix
  if (fsPath.startsWith("file://")) {
    return new globalThis.URL(fsPath);
  }
  const encoded = encodeURIComponent(fsPath).replace(/%2F/g, "/");
  return new globalThis.URL("file://" + encoded);
}

/** The path as bytes: for names that aren't UTF-8. */
export function fileURLToPathBuffer(input: string | globalThis.URL): Buffer {
  if (typeof input !== "string" && !(input instanceof globalThis.URL)) {
    throw invalidArgType("path", "of type string or an instance of URL", input);
  }
  const url = typeof input === "string" ? new URL(input) : input;
  if (url.protocol !== "file:") throwInvalidUrlScheme(url.protocol);
  const bytes = url.pathname.replace(/%([0-9a-f]{2})/gi, (_found, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1");
}

/** What http.request() takes, from a URL. */
export function urlToHttpOptions(url: globalThis.URL): Record<string, unknown> {
  if (url === null || (typeof url !== "object" && typeof url !== "function")) {
    throw invalidArgType("url", "of type object", url);
  }
  const { hostname, pathname, port, username, password, search } = url;
  const options: Record<string, unknown> = {
    __proto__: null,
    ...url,
    protocol: url.protocol,
    hostname: hostname && hostname[0] === "[" ? hostname.slice(1, -1) : hostname,
    hash: url.hash,
    search,
    pathname,
    path: `${pathname || ""}${search || ""}`,
    href: url.href,
  };
  if (port !== "") options.port = Number(port);
  if (username || password) options.auth = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
  return options;
}

const NO_HOST = "none.invalid";

/** The domain as a URL has it: "" if it can't be one. */
export function domainToASCII(domain: string): string {
  const url = new globalThis.URL(`ws://${NO_HOST}`);
  url.hostname = `${domain}`;
  return url.hostname === NO_HOST ? "" : url.hostname;
}

export function domainToUnicode(domain: string): string {
  return toUnicode(domainToASCII(domain));
}

export const format: (urlObject: string | object, options?: FormatOptions) => string = makeFormat(toUnicode);

export default {
  Url,
  parse,
  format,
  resolve,
  resolveObject,
  URL,
  URLSearchParams,
  fileURLToPath,
  fileURLToPathBuffer,
  pathToFileURL,
  urlToHttpOptions,
  domainToASCII,
  domainToUnicode,
};
