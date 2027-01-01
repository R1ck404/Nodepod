// URL module: the WHATWG URL class, file URLs, and the legacy parse/format/resolve
import { invalidArgType } from "../helpers/argument-errors.js";
import { fileURLToPath, fileURLToPathBuffer, pathToFileURL, URL } from "../helpers/file-url.js";
import { type FormatOptions, makeFormat, parse, resolve, resolveObject, Url } from "./legacy-url.js";
import { toUnicode } from "./punycode.js";

export { fileURLToPath, fileURLToPathBuffer, parse, pathToFileURL, resolve, resolveObject, URL, Url };

export const URLSearchParams = globalThis.URLSearchParams;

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
