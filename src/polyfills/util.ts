// Utility helpers: format, inspect, inherits, promisify, deprecate, type checks, etc.

import { Buffer } from "./buffer.js";
import { format, formatWithOptions, inspect, stripVTControlCharacters } from "./inspect.js";
import { invalidArgType, invalidArgValue, nodeError, requireString } from "../helpers/argument-errors.js";
import { callSitesAbove, type CallSite } from "../helpers/call-sites.js";
import { diff } from "../helpers/array-diff.js";
import { isDeepStrictEqual } from "../helpers/deep-equal.js";
import { parseEnvFile } from "../helpers/env-file.js";
import { MIMEParams, MIMEType } from "../helpers/mime-type.js";
import { isNodeStream, isWebStream } from "../helpers/stream-checks.js";
import { shouldColorize } from "../helpers/terminal-colors.js";
import { SYSTEM_ERRORS } from "../constants/errno.js";
import { types } from "./util-types.js";

export { diff, format, formatWithOptions, inspect, isDeepStrictEqual, MIMEParams, MIMEType, stripVTControlCharacters, types };

export function inherits(child: Function, parent: Function): void {
  if (child === undefined || child === null) {
    throw new TypeError("inherits: child constructor must be provided");
  }
  if (parent === undefined || parent === null) return;
  if (parent.prototype === undefined) return;
  (child as any).super_ = parent;
  Object.setPrototypeOf(child.prototype, parent.prototype);
}

// deprecated, equivalent to Object.assign
export function _extend(target: any, source: any): any {
  if (source == null) return target;
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i++) {
    target[keys[i]] = source[keys[i]];
  }
  return target;
}

// process -> codes it has warned about: each is given once
const warnedCodes = new WeakMap<object, Set<string>>();

export function deprecate<T extends Function>(
  fn: T,
  message: string,
  code?: string,
): T {
  let warned = false;
  function deprecated(this: unknown, ...args: unknown[]): unknown {
    const process = warned ? null : (globalThis as any).process;
    warned = true;
    if (process?.emitWarning) {
      let codes = warnedCodes.get(process);
      if (!codes) warnedCodes.set(process, (codes = new Set()));
      if (code === undefined || !codes.has(code)) {
        if (code !== undefined) codes.add(code);
        process.emitWarning(message, "DeprecationWarning", code, deprecated);
      }
    }
    return new.target ? Reflect.construct(fn, args, new.target) : Reflect.apply(fn, this, args);
  }
  Object.setPrototypeOf(deprecated, fn);
  if (fn.prototype) deprecated.prototype = fn.prototype;
  Object.defineProperty(deprecated, "length", { value: fn.length, configurable: true });
  return deprecated as unknown as T;
}

const kPromisifyCustom = Symbol.for("nodejs.util.promisify.custom");

export function promisify<T>(
  fn: (...args: any[]) => void,
): (...args: any[]) => Promise<T> {
  if (typeof fn !== "function") {
    const err = new TypeError('The "original" argument must be of type function');
    (err as any).code = "ERR_INVALID_ARG_TYPE";
    throw err;
  }
  // a function can provide its own promise form (exec, setTimeout, ...)
  const custom = (fn as any)[kPromisifyCustom];
  if (custom !== undefined) {
    if (typeof custom !== "function") {
      const err = new TypeError('The "util.promisify.custom" argument must be of type function');
      (err as any).code = "ERR_INVALID_ARG_TYPE";
      throw err;
    }
    return custom;
  }
  const promisified = function (this: unknown, ...args: any[]): Promise<T> {
    return new Promise((ok, fail) => {
      fn.call(this, ...args, (err: Error | null, result: T) => {
        if (err) fail(err);
        else ok(result);
      });
    });
  };
  Object.setPrototypeOf(promisified, Object.getPrototypeOf(fn));
  Object.defineProperty(promisified, kPromisifyCustom, { value: promisified, configurable: true });
  return promisified;
}
promisify.custom = kPromisifyCustom;

export function callbackify<T>(
  fn: (...args: any[]) => Promise<T>,
): (...args: any[]) => void {
  return (...args: any[]) => {
    const cb = args.pop() as (err: Error | null, result: T) => void;
    fn(...args)
      .then((result) => cb(null, result))
      .catch((err) => cb(err, undefined as unknown as T));
  };
}

export function isArray(val: unknown): val is unknown[] {
  return Array.isArray(val);
}
export function isBoolean(val: unknown): val is boolean {
  return typeof val === "boolean";
}
export function isNull(val: unknown): val is null {
  return val === null;
}
export function isNullOrUndefined(val: unknown): val is null | undefined {
  return val == null;
}
export function isNumber(val: unknown): val is number {
  return typeof val === "number";
}
export function isString(val: unknown): val is string {
  return typeof val === "string";
}
export function isSymbol(val: unknown): val is symbol {
  return typeof val === "symbol";
}
export function isUndefined(val: unknown): val is undefined {
  return val === undefined;
}
export function isRegExp(val: unknown): val is RegExp {
  return val instanceof RegExp;
}
export function isObject(val: unknown): val is object {
  return typeof val === "object" && val !== null;
}
export function isDate(val: unknown): val is Date {
  return val instanceof Date;
}
export function isError(val: unknown): val is Error {
  return val instanceof Error;
}
export function isFunction(val: unknown): val is Function {
  return typeof val === "function";
}
export function isPrimitive(val: unknown): boolean {
  return val === null || (typeof val !== "object" && typeof val !== "function");
}
export function isBuffer(val: unknown): boolean {
  return Buffer.isBuffer(val);
}
export function isPromise(val: unknown): val is Promise<unknown> {
  return (
    typeof val === "object" &&
    val !== null &&
    typeof (val as Promise<unknown>).then === "function"
  );
}

// returns a logger when NODE_DEBUG includes the given section
export function debuglog(section: string): (...args: unknown[]) => void {
  const envDebug =
    (typeof process !== "undefined" && process.env?.NODE_DEBUG) || "";
  const active = envDebug.toLowerCase().includes(section.toLowerCase());

  if (active) {
    return (...args: unknown[]) => {
      console.error(`${section.toUpperCase()} ${process?.pid || 0}:`, ...args);
    };
  }
  return () => {};
}

export const debug = debuglog;

// system errors: -2 is ENOENT, "no such file or directory"

const systemErrors = new Map<number, readonly [name: string, text: string]>(SYSTEM_ERRORS);

export function getSystemErrorMap(): Map<number, [string, string]> {
  return new Map(SYSTEM_ERRORS.map(([number, [name, text]]) => [number, [name, text]]));
}

function requireErrorNumber(value: unknown): asserts value is number {
  if (typeof value !== "number") throw invalidArgType("err", "of type number", value);
  if (value >= 0 || !Number.isSafeInteger(value)) {
    throw nodeError(
      RangeError,
      "ERR_OUT_OF_RANGE",
      `The value of "err" is out of range. It must be a negative integer. Received ${inspect(value)}`,
    );
  }
}

export function getSystemErrorName(err: number): string {
  requireErrorNumber(err);
  return systemErrors.get(err)?.[0] ?? `Unknown system error ${err}`;
}

export function getSystemErrorMessage(err: number): string {
  requireErrorNumber(err);
  return systemErrors.get(err)?.[1] ?? `Unknown system error ${err}`;
}

export function getCallSites(frameCount: number | { sourceMap?: boolean } = 10, options?: { sourceMap?: boolean }): CallSite[] {
  if (options === undefined && typeof frameCount === "object") {
    options = frameCount;
    frameCount = 10;
  }
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw invalidArgType("options", "of type object", options);
  }
  if (options?.sourceMap !== undefined && typeof options.sourceMap !== "boolean") {
    throw invalidArgType("options.sourceMap", "of type boolean", options.sourceMap);
  }
  if (typeof frameCount !== "number") throw invalidArgType("frameCount", "of type number", frameCount);
  if (!(frameCount >= 1 && frameCount <= 200)) {
    throw nodeError(
      RangeError,
      "ERR_OUT_OF_RANGE",
      `The value of "frameCount" is out of range. It must be >= 1 && <= 200. Received ${inspect(frameCount)}`,
    );
  }
  return callSitesAbove(getCallSites, Math.floor(frameCount));
}

export const getCallSite = deprecate(
  getCallSites,
  "The `util.getCallSite` API has been renamed to `util.getCallSites()`.",
  "ExperimentalWarning",
);

export function parseEnv(content: string): Record<string, string> {
  requireString(content, "content");
  return parseEnvFile(content);
}

export function toUSVString(input: unknown): string {
  const text = `${input as string}` as string & { toWellFormed?(): string };
  // a surrogate without its other half
  return (
    text.toWellFormed?.() ??
    text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (found) => (found.length === 2 ? found : "\uFFFD"))
  );
}

/** Resolves when `signal` is aborted. */
export async function aborted(signal: AbortSignal, resource: object): Promise<Event | undefined> {
  if (signal === null || typeof signal !== "object" || !("aborted" in signal)) {
    throw invalidArgType("signal", "an instance of AbortSignal", signal);
  }
  if (resource === null || (typeof resource !== "object" && typeof resource !== "function")) {
    throw invalidArgType("resource", "of type object", resource);
  }
  if (signal.aborted) return undefined;
  return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function logWithTime(...args: unknown[]): void {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((part) => String(part).padStart(2, "0"));
  console.log("%s - %s", `${now.getDate()} ${MONTHS[now.getMonth()]} ${time.join(":")}`, format(...args));
}

export const log = deprecate(
  logWithTime,
  "The `util.log API is deprecated. Please use console.log() with a custom formatter or a third-party logger instead.",
  "DEP0059",
);

// styleText (Node.js 21.7+)

export function styleText(
  format: string | string[],
  text: string,
  options: { validateStream?: boolean; stream?: any } = {},
): string {
  requireString(text, "text");
  const { validateStream = true, stream = (globalThis as any).process?.stdout } = options;
  if (typeof validateStream !== "boolean") throw invalidArgType("options.validateStream", "of type boolean", validateStream);
  if (validateStream && !isNodeStream(stream) && !isWebStream(stream)) {
    throw invalidArgType("stream", "an instance of ReadableStream, WritableStream, or Stream", stream);
  }
  const styles = (Array.isArray(format) ? format : [format])
    .filter((name) => name !== "none")
    .map((name) => {
      const style = inspect.colors[name];
      if (style) return style;
      const allowed = Object.keys(inspect.colors).map((known) => `'${known}'`).join(", ");
      throw invalidArgValue("format", name, `must be one of: ${allowed}`);
    });
  // (no colours in a file or a pipe)
  if (validateStream && !shouldColorize(stream)) return text;

  const code = (n: number) => `\x1b[${n}m`;
  let result = text;
  for (const [start, end] of styles) {
    // the style goes on after text in it that ends the same kind of style
    result = result.replaceAll(code(end), (found, offset: number, all: string) => {
      if (offset + found.length === all.length) return found;
      // (22 ends both bold and dim)
      return end === 22 ? found + code(start) : code(start);
    });
  }
  const starts = styles.map(([start]) => code(start)).join("");
  const ends = styles.map(([, end]) => code(end)).reverse().join("");
  return starts + result + ends;
}

// parseArgs (Node.js 18.3+)

interface ParseArgsOptionConfig {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
  default?: string | boolean | string[] | boolean[];
}

interface ParseArgsConfig {
  args?: string[];
  options?: Record<string, ParseArgsOptionConfig>;
  strict?: boolean;
  allowPositionals?: boolean;
  tokens?: boolean;
}

interface ParseArgsResult {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
  tokens?: Array<{
    kind: string;
    name?: string;
    value?: string | boolean;
    index: number;
  }>;
}

export function parseArgs(config?: ParseArgsConfig): ParseArgsResult {
  const args =
    config?.args ??
    (typeof process !== "undefined" ? process.argv.slice(2) : []);
  const optDefs = config?.options ?? {};
  const allowPositionals = config?.allowPositionals ?? !config?.options;
  const strict = config?.strict ?? true;
  const wantTokens = config?.tokens ?? false;

  // Build short → long name map
  const shortMap: Record<string, string> = {};
  for (const [name, def] of Object.entries(optDefs)) {
    if (def.short) shortMap[def.short] = name;
  }

  const values: Record<
    string,
    string | boolean | (string | boolean)[] | undefined
  > = {};
  const positionals: string[] = [];
  const tokens: Array<{
    kind: string;
    name?: string;
    value?: string | boolean;
    index: number;
  }> = [];

  // Initialize defaults
  for (const [name, def] of Object.entries(optDefs)) {
    if (def.default !== undefined) {
      values[name] = def.default;
    }
  }

  let i = 0;
  let afterDash = false;
  while (i < args.length) {
    const arg = args[i];

    if (afterDash || !arg.startsWith("-") || arg === "-") {
      if (!allowPositionals && strict && !afterDash) {
        throw new Error(`Unexpected argument '${arg}'`);
      }
      positionals.push(arg);
      if (wantTokens) tokens.push({ kind: "positional", value: arg, index: i });
      i++;
      continue;
    }

    if (arg === "--") {
      afterDash = true;
      if (wantTokens) tokens.push({ kind: "option-terminator", index: i });
      i++;
      continue;
    }

    // --long or --long=value
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const rawName = eqIdx !== -1 ? arg.slice(2, eqIdx) : arg.slice(2);
      const def = optDefs[rawName];

      if (!def && strict) {
        throw new Error(`Unknown option '--${rawName}'`);
      }

      const type = def?.type ?? "boolean";
      let val: string | boolean;

      if (type === "boolean") {
        val = eqIdx !== -1 ? arg.slice(eqIdx + 1) !== "false" : true;
      } else {
        if (eqIdx !== -1) {
          val = arg.slice(eqIdx + 1);
        } else if (i + 1 < args.length) {
          val = args[++i];
        } else {
          throw new Error(`Option '--${rawName}' requires a value`);
        }
      }

      if (def?.multiple) {
        const arr = (values[rawName] as (string | boolean)[] | undefined) ?? [];
        arr.push(val);
        values[rawName] = arr;
      } else {
        values[rawName] = val;
      }

      if (wantTokens)
        tokens.push({ kind: "option", name: rawName, value: val, index: i });
      i++;
      continue;
    }

    // -s (short options)
    if (arg.startsWith("-") && arg.length > 1) {
      // Handle combined short flags: -abc → -a -b -c
      const chars = arg.slice(1);
      for (let c = 0; c < chars.length; c++) {
        const ch = chars[c];
        const longName = shortMap[ch];

        if (!longName && strict) {
          throw new Error(`Unknown option '-${ch}'`);
        }

        const name = longName ?? ch;
        const def = longName ? optDefs[longName] : undefined;
        const type = def?.type ?? "boolean";

        let val: string | boolean;
        if (type === "boolean") {
          val = true;
        } else {
          // Rest of chars is the value, or next arg
          const rest = chars.slice(c + 1);
          if (rest.length > 0) {
            val = rest;
            c = chars.length; // break inner loop
          } else if (i + 1 < args.length) {
            val = args[++i];
          } else {
            throw new Error(`Option '-${ch}' requires a value`);
          }
        }

        if (def?.multiple) {
          const arr = (values[name] as (string | boolean)[] | undefined) ?? [];
          arr.push(val);
          values[name] = arr;
        } else {
          values[name] = val;
        }

        if (wantTokens)
          tokens.push({ kind: "option", name, value: val, index: i });
      }
      i++;
      continue;
    }

    i++;
  }

  const result: ParseArgsResult = { values, positionals };
  if (wantTokens) result.tokens = tokens;
  return result;
}

export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;

export default {
  format,
  formatWithOptions,
  inspect,
  inherits,
  _extend,
  deprecate,
  promisify,
  callbackify,
  isDeepStrictEqual,
  debuglog,
  debug,
  stripVTControlCharacters,
  isArray,
  isBoolean,
  isNull,
  isNullOrUndefined,
  isNumber,
  isString,
  isSymbol,
  isUndefined,
  isRegExp,
  isObject,
  isDate,
  isError,
  isFunction,
  isPrimitive,
  isBuffer,
  isPromise,
  styleText,
  parseArgs,
  types,
  TextEncoder,
  TextDecoder,
  getSystemErrorMap,
  getSystemErrorName,
  getSystemErrorMessage,
  getCallSites,
  getCallSite,
  parseEnv,
  toUSVString,
  aborted,
  log,
  diff,
  MIMEType,
  MIMEParams,
};
