// The URL class that programs get, and file URLs from paths and back.
// fileURLToPath and pathToFileURL are ported from Node's lib/internal/url.js.

import { Buffer } from "../polyfills/buffer.js";
import { posix, win32 } from "../polyfills/path.js";
import { toUnicode } from "../polyfills/punycode.js";
import { invalidArgType, invalidArgValue, nodeError, requireString } from "./argument-errors.js";
import { withName } from "./class-names.js";

type NativeUrl = globalThis.URL;

// Chromium reads a file: URL without `//` (`"file:" + __filename`, as zx's
// cli builds its own URL) as naming a host: file:/home/a -> file://home/a.
// node, per WHATWG, keeps it all path: file:///home/a.
export function toNodeFileUrl(input: string): string {
  // Chromium on Windows treats file:////workspace/... as a UNC host and
  // drops /workspace from pathname. Guest paths are POSIX, so retain that
  // segment by canonicalizing redundant leading slashes before parsing.
  if (/^file:\/{4,}/i.test(input)) return input.replace(/^file:\/{4,}/i, "file:///");
  const m = /^file:(?!\/\/)\/?/i.exec(input);
  return m ? "file:///" + input.slice(m[0].length) : input;
}

function makeUrlClass(Native: typeof globalThis.URL): typeof globalThis.URL {
  // a second engine in the same realm
  if ((Native as { __nodepodPatched?: boolean }).__nodepodPatched) return Native;

  const construct = (url: string, base: string | undefined, target: Function): NativeUrl =>
    Reflect.construct(Native, base === undefined ? [url] : [url, base], target);

  const Url = withName("URL", function (this: unknown, ...args: unknown[]): NativeUrl {
    if (!new.target) throw new TypeError("Class constructor URL cannot be invoked without 'new'");
    if (args.length === 0) {
      throw nodeError(TypeError, "ERR_MISSING_ARGS", 'The "url" argument must be specified');
    }
    const input = `${args[0]}`;
    const inputBase = args[1] === undefined ? undefined : `${args[1]}`;
    // ("file:name" is relative to the base)
    const url = inputBase === undefined || /^file:\//i.test(input) ? toNodeFileUrl(input) : input;
    const base = inputBase === undefined ? undefined : toNodeFileUrl(inputBase);
    try {
      return construct(url, base, new.target);
    } catch {
      // bundlers (rolldown, rollup, Vite) prefix virtual module paths with
      // null bytes (\0module, %00module), which Chrome's URL rejects
      if (url.includes("%00") || url.includes("\0")) {
        const sanitized = url
          .replace(/%00|\0/g, "__v_nul__")
          // file:// absolute paths need three slashes
          .replace(/^file:\/\/([^/])/, "file:///$1");
        try {
          return construct(sanitized, base, new.target);
        } catch {
          // not a URL for another reason
        }
      }
      const error = nodeError(TypeError, "ERR_INVALID_URL", "Invalid URL");
      throw Object.assign(error, { input }, inputBase === undefined ? {} : { base: inputBase });
    }
  }) as unknown as typeof globalThis.URL & { __nodepodPatched?: boolean };

  const attempt = (args: [string, string?]): NativeUrl | null => {
    try {
      return new Url(...args);
    } catch {
      return null;
    }
  };
  // one prototype: what the browser itself makes is an instance too
  Object.defineProperty(Url, "prototype", { value: Native.prototype, writable: false });
  Object.defineProperty(Native.prototype, "constructor", { value: Url, configurable: true, writable: true });
  const statics: Record<string, unknown> = {
    canParse: (...args: [string, string?]) => attempt(args) !== null,
    parse: (...args: [string, string?]) => attempt(args),
    createObjectURL: Native.createObjectURL?.bind(Native),
    revokeObjectURL: Native.revokeObjectURL?.bind(Native),
  };
  for (const [name, value] of Object.entries(statics)) {
    if (value) Object.defineProperty(Url, name, { value, configurable: true, enumerable: true, writable: true });
  }
  Object.defineProperty(Url, "__nodepodPatched", { value: true });
  return Url;
}

/** The browser's URL, parsing file: URLs and failing as Node's does. */
export const URL: typeof globalThis.URL = makeUrlClass(globalThis.URL);
export type URL = NativeUrl;

const isUrl = (value: unknown): value is NativeUrl => {
  const url = value as (NativeUrl & { auth?: unknown; path?: unknown }) | null | undefined;
  return Boolean(url?.href && url.protocol && url.auth === undefined && url.path === undefined);
};

export interface FileUrlOptions {
  /** Paths as on Windows: node:url has this option everywhere. */
  windows?: boolean;
}

function toFileUrl(path: unknown): NativeUrl {
  if (typeof path === "string") path = new URL(path);
  else if (!isUrl(path)) throw invalidArgType("path", "of type string or an instance of URL", path);
  const url = path as NativeUrl;
  if (url.protocol !== "file:") {
    throw nodeError(TypeError, "ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
  }
  return url;
}

const invalidPath = (reason: string, url: NativeUrl): Error =>
  Object.assign(nodeError(TypeError, "ERR_INVALID_FILE_URL_PATH", `File URL path ${reason}`), { input: url });

function requireNoHost(url: NativeUrl): void {
  if (url.hostname === "") return;
  throw nodeError(TypeError, "ERR_INVALID_FILE_URL_HOST", 'File URL host must be "localhost" or empty on linux');
}

export function fileURLToPath(path: string | NativeUrl, options?: FileUrlOptions): string {
  const url = toFileUrl(path);
  if (!options?.windows) {
    requireNoHost(url);
    const pathname = url.pathname;
    if (!pathname.includes("%")) return pathname;
    if (/%2f/i.test(pathname)) throw invalidPath("must not include encoded / characters", url);
    return decodeURIComponent(pathname);
  }
  if (/%(?:2f|5c)/i.test(url.pathname)) throw invalidPath("must not include encoded \\ or / characters", url);
  const pathname = decodeURIComponent(url.pathname.replace(/\//g, "\\"));
  if (url.hostname !== "") return `\\\\${toUnicode(url.hostname)}${pathname}`;
  if (!/^.[a-z]:/is.test(pathname)) throw invalidPath("must be absolute", url);
  return pathname.slice(1);
}

/** The path as bytes: for names that aren't UTF-8. */
export function fileURLToPathBuffer(path: string | NativeUrl, options?: FileUrlOptions): Buffer {
  const url = toFileUrl(path);
  const decode = (text: string): Buffer =>
    Buffer.from(
      text.replace(/%([0-9a-f]{2})/gi, (_found, hex: string) => String.fromCharCode(parseInt(hex, 16))),
      "latin1",
    );
  if (!options?.windows) {
    requireNoHost(url);
    return decode(url.pathname);
  }
  const pathname = decode(url.pathname.replace(/\//g, "\\"));
  if (url.hostname !== "") return Buffer.concat([Buffer.from(`\\\\${toUnicode(url.hostname)}`), pathname]);
  if (!/^.[a-z]:/is.test(pathname.toString("latin1", 0, 3))) throw invalidPath("must be absolute", url);
  return pathname.subarray(1) as Buffer;
}

const encodeCharacter = (character: string): string =>
  `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;

export function pathToFileURL(path: string, options?: FileUrlOptions): NativeUrl {
  requireString(path, "path");
  if (!options?.windows) {
    let resolved = posix.resolve(path);
    // resolving drops a slash at the end
    if (path.endsWith("/") && !resolved.endsWith("/")) resolved += "/";
    return new URL(`file://${resolved.replace(/[%\\\n\r\t?#[\]^|~]/g, encodeCharacter)}`);
  }

  const isUNC = path.startsWith("\\\\");
  let resolved = isUNC ? path : win32.resolve(path);
  let host = "";
  if (isUNC || resolved.startsWith("\\\\")) {
    const start = resolved.startsWith("\\\\?\\UNC\\") ? 8 : 2;
    const end = resolved.indexOf("\\", start);
    if (end === -1) throw invalidArgValue("path", resolved, "Missing UNC resource path");
    if (end === 2) throw invalidArgValue("path", resolved, "Empty UNC servername");
    host = resolved.slice(start, end);
    // \\?\C:\x is C:\x without the length limit
    if (host === "?") host = "";
    resolved = resolved.slice(end);
  } else {
    if (/[\\/]$/.test(path) && !resolved.endsWith("\\")) resolved += "/";
    resolved = `/${resolved}`;
  }
  return new URL(`file://${host}${resolved.replace(/[%\n\r\t?#[\]^|~]/g, encodeCharacter).replace(/\\/g, "/")}`);
}
