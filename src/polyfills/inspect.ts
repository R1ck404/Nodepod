// util.inspect and util.format.
//
// What a value looks like, when it takes several lines and how long arrays
// are laid out follow lib/internal/util/inspect.js of Node.js 22 (MIT, see
// THIRD-PARTY-NOTICES.md). Node looks inside values through V8; where a
// browser can't, this shows what it can:
// - a promise counts as pending, unless it is one of the engine's own
// - a proxy is read through its traps, so it looks like what it pretends to be
// - map and set iterators, which would have to be used up, show no items

import { isModuleNamespace } from "../helpers/module-namespace.js";
import { Buffer } from "./buffer.js";
import { errorStack, withFullMessage } from "../helpers/error-stack.js";

export type Stylize = (text: string, style: string) => string;

export interface InspectOptions {
  showHidden?: boolean;
  depth?: number | null;
  colors?: boolean;
  customInspect?: boolean;
  showProxy?: boolean;
  maxArrayLength?: number | null;
  maxStringLength?: number | null;
  breakLength?: number;
  compact?: boolean | number;
  sorted?: boolean | ((a: string, b: string) => number);
  getters?: boolean | "get" | "set";
  numericSeparator?: boolean;
}

interface Context extends Required<InspectOptions> {
  depth: number | null;
  maxArrayLength: number;
  maxStringLength: number;
  stylize: Stylize;
  /** the objects around the value being formatted */
  seen: unknown[];
  /** objects that contain themselves -> their number */
  circular?: Map<unknown, number>;
  indent: number;
  /** how deep the value last formatted was */
  currentDepth: number;
  /** characters written so far, per indentation */
  written: Record<number, number>;
  /** the options as given, when Node doesn't know some of them */
  userOptions?: object;
}

const customInspect = Symbol.for("nodejs.util.inspect.custom");

const defaultOptions: Required<InspectOptions> = Object.seal({
  showHidden: false,
  depth: 2,
  colors: false,
  customInspect: true,
  showProxy: false,
  maxArrayLength: 100,
  maxStringLength: 10000,
  breakLength: 80,
  compact: 3,
  sorted: false,
  getters: false,
  numericSeparator: false,
});

const hasOwn = (value: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(value, key);
const isEnumerable = (value: object, key: PropertyKey): boolean =>
  Object.prototype.propertyIsEnumerable.call(value, key);
const plain: Stylize = (text) => text;
const plural = (count: number): string => (count > 1 ? "s" : "");
const moreItems = (count: number): string => `... ${count} more item${plural(count)}`;

// ── Colours ──

const colors: Record<string, [number, number]> = {
  reset: [0, 0],
  bold: [1, 22],
  dim: [2, 22],
  italic: [3, 23],
  underline: [4, 24],
  blink: [5, 25],
  inverse: [7, 27],
  hidden: [8, 28],
  strikethrough: [9, 29],
  doubleunderline: [21, 24],
  black: [30, 39],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  white: [37, 39],
  bgBlack: [40, 49],
  bgRed: [41, 49],
  bgGreen: [42, 49],
  bgYellow: [43, 49],
  bgBlue: [44, 49],
  bgMagenta: [45, 49],
  bgCyan: [46, 49],
  bgWhite: [47, 49],
  framed: [51, 54],
  overlined: [53, 55],
  gray: [90, 39],
  redBright: [91, 39],
  greenBright: [92, 39],
  yellowBright: [93, 39],
  blueBright: [94, 39],
  magentaBright: [95, 39],
  cyanBright: [96, 39],
  whiteBright: [97, 39],
  bgGray: [100, 49],
  bgRedBright: [101, 49],
  bgGreenBright: [102, 49],
  bgYellowBright: [103, 49],
  bgBlueBright: [104, 49],
  bgMagentaBright: [105, 49],
  bgCyanBright: [106, 49],
  bgWhiteBright: [107, 49],
};

const colorAliases: Record<string, string[]> = {
  gray: ["grey", "blackBright"],
  bgGray: ["bgGrey", "bgBlackBright"],
  dim: ["faint"],
  strikethrough: ["crossedout", "strikeThrough", "crossedOut"],
  hidden: ["conceal"],
  inverse: ["swapColors", "swapcolors"],
  doubleunderline: ["doubleUnderline"],
};
for (const [name, aliases] of Object.entries(colorAliases)) {
  for (const alias of aliases) {
    Object.defineProperty(colors, alias, {
      get: () => colors[name],
      set: (value) => {
        colors[name] = value;
      },
      configurable: true,
    });
  }
}

const styles: Record<string, string> = Object.assign(Object.create(null), {
  special: "cyan",
  number: "yellow",
  bigint: "yellow",
  boolean: "yellow",
  undefined: "grey",
  null: "bold",
  string: "green",
  symbol: "green",
  date: "magenta",
  regexp: "red",
  module: "underline",
});

const inColor: Stylize = (text, style) => {
  const color = colors[styles[style]];
  return color ? `\x1b[${color[0]}m${text}\x1b[${color[1]}m` : text;
};

const RE_ANSI = new RegExp(
  "[\\u001B\\u009B][[\\]()#;?]*" +
    "(?:(?:(?:(?:;[-a-zA-Z\\d\\/\\#&.:=?%@~_]+)*" +
    "|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/\\#&.:=?%@~_]*)*)?" +
    "(?:\\u0007|\\u001B\\u005C|\\u009C))" +
    "|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?" +
    "[\\dA-PR-TZcf-nq-uy=><~]))",
  "g",
);

export function stripVTControlCharacters(text: string): string {
  return text.replace(RE_ANSI, "");
}

const RE_ZERO_WIDTH = /[\0-\x1f\x7f-\x9f\u200b-\u200f\p{Mn}\p{Me}\ufe00-\ufe0f]/u;
const RE_FULL_WIDTH =
  /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4c6\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6b\uff01-\uff60\uffe0-\uffe6\u{1f200}-\u{1f251}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u;

/** The columns a text takes in a terminal. */
function widthOf(text: string, mayHaveColors: boolean): number {
  if (mayHaveColors) text = stripVTControlCharacters(text);
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(text)) return text.length;
  let width = 0;
  for (const char of text.normalize("NFC")) {
    if (!RE_ZERO_WIDTH.test(char)) width += RE_FULL_WIDTH.test(char) ? 2 : 1;
  }
  return width;
}

// ── Primitives ──

const ESCAPED: Record<string, string> = { "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", "\\": "\\\\", "'": "\\'" };
// control characters, backslashes and half surrogate pairs
// eslint-disable-next-line no-control-regex
const RE_ESCAPE = /[\0-\x1f\\\x7f-\x9f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
// eslint-disable-next-line no-control-regex
const RE_ESCAPE_QUOTE = /[\0-\x1f'\\\x7f-\x9f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function escapeCharacter(char: string): string {
  const code = char.charCodeAt(0);
  return ESCAPED[char] ?? (code < 256 ? `\\x${code.toString(16).toUpperCase().padStart(2, "0")}` : `\\u${code.toString(16)}`);
}

/** The text in quotes that it doesn't have itself, if possible. */
function quote(text: string): string {
  let mark = "'";
  if (text.includes("'")) {
    if (!text.includes('"')) mark = '"';
    else if (!text.includes("`") && !text.includes("${")) mark = "`";
  }
  return mark + text.replace(mark === "'" ? RE_ESCAPE_QUOTE : RE_ESCAPE, escapeCharacter) + mark;
}

const groupThousands = (digits: string): string => digits.replace(/(?<=\d)(?=(?:\d{3})+$)/g, "_");

function numberText(value: number | bigint, numericSeparator: boolean): string {
  const text = Object.is(value, -0) && !numericSeparator ? "-0" : String(value);
  const end = typeof value === "bigint" ? "n" : "";
  if (!numericSeparator || !/^-?\d+(?:\.\d+)?$/.test(text)) return text + end;
  const [whole, fraction] = text.split(".");
  return groupThousands(whole) + (fraction === undefined ? "" : `.${fraction.replace(/\d{3}(?=\d)/g, "$&_")}`) + end;
}

const formatNumber = (ctx: Context, value: number | bigint): string =>
  ctx.stylize(numberText(value, ctx.numericSeparator), typeof value);

function formatPrimitive(ctx: Context, value: unknown, stylize = ctx.stylize): string {
  switch (typeof value) {
    case "string": {
      let more = "";
      let text = value;
      if (text.length > ctx.maxStringLength) {
        const rest = text.length - ctx.maxStringLength;
        text = text.slice(0, ctx.maxStringLength);
        more = `... ${rest} more character${plural(rest)}`;
      }
      if (ctx.compact !== true && text.length > 16 && text.length > ctx.breakLength - ctx.indent - 4) {
        const lines = text.split(/(?<=\n)/).map((line) => stylize(quote(line), "string"));
        return lines.join(` +\n${" ".repeat(ctx.indent + 2)}`) + more;
      }
      return stylize(quote(text), "string") + more;
    }
    case "number":
    case "bigint":
      return stylize(numberText(value, ctx.numericSeparator), typeof value);
    default:
      return stylize(String(value), typeof value);
  }
}

// ── What kind of object ──

const BUILT_INS = new Set(
  (
    "Object Function Array Number Boolean String Symbol BigInt Date Promise RegExp Error AggregateError EvalError " +
    "RangeError ReferenceError SyntaxError TypeError URIError ArrayBuffer Uint8Array Int8Array " +
    "Uint16Array Int16Array Uint32Array Int32Array Float16Array Float32Array Float64Array Uint8ClampedArray " +
    "BigUint64Array BigInt64Array DataView Map Set Iterator WeakMap WeakSet WeakRef Proxy " +
    "FinalizationRegistry"
  ).split(" "),
);

/** What Object.prototype.toString calls it. */
const kindOf = (value: unknown): string => Object.prototype.toString.call(value).slice(8, -1);

type Probe = (value: unknown) => unknown;

const method =
  (method: Function, ...args: unknown[]): Probe =>
  (value) => method.call(value, ...args);
const getter = (prototype: object | undefined, name: PropertyKey): Probe =>
  method((prototype && Object.getOwnPropertyDescriptor(prototype, name)?.get) ?? fail);

function fail(): never {
  throw new TypeError("not supported here");
}

const typedArrayName = getter(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag) as (
  value: unknown,
) => string;

// each throws for a value that isn't one, whatever its prototype says
const PROBES: Record<string, Probe> = {
  Map: getter(Map.prototype, "size"),
  Set: getter(Set.prototype, "size"),
  WeakMap: method(WeakMap.prototype.has, {}),
  WeakSet: method(WeakSet.prototype.has, {}),
  Date: method(Date.prototype.getTime),
  RegExp: method(RegExp.prototype.exec, ""),
  ArrayBuffer: getter(ArrayBuffer.prototype, "byteLength"),
  SharedArrayBuffer: getter(globalThis.SharedArrayBuffer?.prototype, "byteLength"),
  Number: method(Number.prototype.valueOf),
  String: method(String.prototype.valueOf),
  Boolean: method(Boolean.prototype.valueOf),
  BigInt: method(BigInt.prototype.valueOf),
  Symbol: method(Symbol.prototype.valueOf),
};

/**
 * Whether the value really is a `name`. Only values that may be one are
 * tried, as throwing is slow: those that inherit from it or say they are one,
 * and those without a prototype to tell.
 */
function isA(name: string, value: object, kind: string, noPrototype: boolean): boolean {
  if (!noPrototype && kind !== name) {
    const type = (globalThis as any)[name];
    if (typeof type !== "function" || !isInstance(value, type)) return false;
  }
  try {
    PROBES[name](value);
    return true;
  } catch {
    return false;
  }
}

function isInstance(value: unknown, type: Function): boolean {
  try {
    return value instanceof type;
  } catch {
    return false;
  }
}

const isError = (value: unknown): value is Error =>
  value instanceof Error ||
  // an error of another realm
  (typeof value === "object" && value !== null && kindOf(value) === "Error" && !(Symbol.toStringTag in value));

/** The class of a value: null without a prototype. */
function constructorName(ctx: Context, value: object, level: number, inherited?: string[]): string | null {
  let first: object | null | undefined;
  for (let object: object | null = value; object; ) {
    const type = Object.getOwnPropertyDescriptor(object, "constructor")?.value;
    if (typeof type === "function" && type.name !== "" && isInstance(value, type)) {
      if (inherited && (first !== object || !BUILT_INS.has(type.name))) {
        addInherited(ctx, value, first || value, level, inherited);
      }
      return String(type.name);
    }
    object = Object.getPrototypeOf(object);
    if (first === undefined) first = object;
  }
  if (!first) return null;
  // its prototypes lead to no class
  if (ctx.depth !== null && level > ctx.depth) return "Object <Complex prototype>";
  const name = constructorName(ctx, first, level + 1, inherited);
  return `Object <${name ?? inspect(first, { ...ctx, customInspect: false, depth: -1 } as InspectOptions)}>`;
}

/** What its own classes define on their prototypes, for `showHidden`. */
function addInherited(ctx: Context, value: object, object: object, level: number, output: string[]): void {
  const shown = new Set<PropertyKey>(["constructor"]);
  for (let depth = 0; depth < 3; depth++) {
    if (depth !== 0 || value === object) {
      object = Object.getPrototypeOf(object);
      if (object === null) return;
      const type = Object.getOwnPropertyDescriptor(object, "constructor")?.value;
      if (typeof type === "function" && BUILT_INS.has(type.name)) return;
    }
    ctx.seen.push(value);
    for (const key of Reflect.ownKeys(object)) {
      if (shown.has(key) || hasOwn(value, key)) continue;
      shown.add(key);
      const property = Object.getOwnPropertyDescriptor(object, key)!;
      if (typeof property.value === "function") continue;
      const text = formatProperty(ctx, object, level, key, false, property, value);
      output.push(ctx.colors ? `\x1b[2m${text}\x1b[22m` : text);
    }
    ctx.seen.pop();
  }
}

/** `Foo(2) [tag] `: what comes before the brackets. */
function prefixOf(constructor: string | null, tag: string, fallback: string, size = ""): string {
  if (constructor === null) {
    return `[${fallback}${size}: null prototype] ${tag !== "" && fallback !== tag ? `[${tag}] ` : ""}`;
  }
  let shown = tag !== "";
  if (shown) {
    // not for a tag that is a word of the class's name already
    const at = constructor.indexOf(tag);
    const next = constructor[at + tag.length];
    shown = at === -1 || (next !== undefined && next === next.toLowerCase());
  }
  return `${constructor}${size} ${shown ? `[${tag}] ` : ""}`;
}

function keysOf(value: object, showHidden: boolean): PropertyKey[] {
  const symbols = Object.getOwnPropertySymbols(value);
  if (showHidden) return [...Object.getOwnPropertyNames(value), ...symbols];
  const keys: PropertyKey[] = Object.keys(value);
  for (const symbol of symbols) if (isEnumerable(value, symbol)) keys.push(symbol);
  return keys;
}

// From this length on, the indices of an array take too long to go through
// for the other properties it may have.
const MAX_LENGTH_WITH_KEYS = 10_000;

/** The properties of an array besides its items. */
function extraKeysOf(value: ArrayLike<unknown>, showHidden: boolean): PropertyKey[] {
  if (value.length > MAX_LENGTH_WITH_KEYS) return [];
  const keys = keysOf(value as unknown as object, showHidden);
  // indices come first
  let start = keys.length;
  while (start > 0 && !isIndex(keys[start - 1])) start--;
  return keys.slice(start);
}

const isIndex = (key: PropertyKey): boolean =>
  typeof key === "string" && /^(?:0|[1-9]\d{0,9})$/.test(key) && Number(key) < 2 ** 32 - 1;

// Objects of the browser have their state in getters of their prototype. Node
// prints the same classes with these.
const PLATFORM_STATE: Record<string, string[] | ((value: any) => unknown)> = {
  URL: ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "searchParams", "hash"],
  Response: ["status", "statusText", "headers", "body", "bodyUsed", "ok", "redirected", "type", "url"],
  Request: ["method", "url", "headers", "destination", "referrer", "referrerPolicy", "mode", "credentials", "cache", "redirect", "integrity", "keepalive", "signal"],
  Blob: ["size", "type"],
  File: ["size", "type", "name", "lastModified"],
  AbortSignal: ["aborted"],
  AbortController: ["signal"],
  ReadableStream: ["locked"],
  WritableStream: ["locked"],
  Headers: (value: Headers) => Object.fromEntries([...(value as any)]),
  FormData: (value: FormData) => {
    const state: Record<string, unknown> = {};
    for (const key of new Set((value as any).keys() as Iterable<string>)) {
      const all = value.getAll(key);
      state[key] = all.length === 1 ? all[0] : all;
    }
    return state;
  },
  URLSearchParams: (value: URLSearchParams) => new Map(value as any),
  TextDecoder: ["encoding", "fatal", "ignoreBOM"],
  TextEncoder: ["encoding"],
};

function platformState(kind: string, value: object): object | null {
  const state = hasOwn(PLATFORM_STATE, kind) ? PLATFORM_STATE[kind] : undefined;
  if (!state || !isInstance(value, (globalThis as any)[kind])) return null;
  try {
    if (typeof state === "function") return state(value) as object;
    const result: Record<string, unknown> = {};
    for (const name of state) if (name in value) result[name] = (value as any)[name];
    return result;
  } catch {
    // only its prototype is one
    return null;
  }
}

// ── Objects ──

function formatValue(ctx: Context, value: unknown, level: number, inTypedArray = false): string {
  if (value === null) return ctx.stylize("null", "null");
  if (typeof value !== "object" && typeof value !== "function") return formatPrimitive(ctx, value);
  const object = value as object;

  // (`in`: a proxy that has something for every name doesn't mean this one)
  if (ctx.customInspect && customInspect in object) {
    const custom = (object as any)[customInspect];
    if (
      typeof custom === "function" &&
      custom !== inspect &&
      // the prototype that defines it is no instance
      Object.getOwnPropertyDescriptor(object, "constructor")?.value?.prototype !== object
    ) {
      const depth = ctx.depth === null ? null : ctx.depth - level;
      const result = custom.call(object, depth, optionsOf(ctx), inspect);
      if (result !== object) {
        return typeof result === "string" ? indented(ctx, result) : formatValue(ctx, result, level);
      }
    }
  }

  if (ctx.seen.includes(object)) {
    ctx.circular ??= new Map();
    let index = ctx.circular.get(object);
    if (index === undefined) ctx.circular.set(object, (index = ctx.circular.size + 1));
    return ctx.stylize(`[Circular *${index}]`, "special");
  }
  return formatObject(ctx, object, level, inTypedArray);
}

const indented = (ctx: Context, text: string): string =>
  ctx.indent === 0 ? text : text.replaceAll("\n", `\n${" ".repeat(ctx.indent)}`);

function optionsOf(ctx: Context): object {
  const options: Record<string, unknown> = { stylize: ctx.stylize };
  for (const key of Object.keys(defaultOptions)) options[key] = (ctx as any)[key];
  return { ...options, ...ctx.userOptions };
}

function formatObject(ctx: Context, value: any, level: number, inTypedArray: boolean): string {
  const tooDeep = ctx.depth !== null && level > ctx.depth;
  let inherited: string[] | undefined = ctx.showHidden && !tooDeep ? [] : undefined;
  let constructor = constructorName(ctx, value, level, inherited);
  if (inherited?.length === 0) inherited = undefined;

  let tag = value[Symbol.toStringTag];
  // an own property is listed with the others
  if (typeof tag !== "string" || (tag !== "" && (ctx.showHidden ? hasOwn : isEnumerable)(value, Symbol.toStringTag))) {
    tag = "";
  }

  const kind = kindOf(value);
  const noPrototype = constructor === null;
  const is = (name: string): boolean => isA(name, value, kind, noPrototype);
  const isEmpty = (): boolean => keys.length === 0 && inherited === undefined;

  let keys: PropertyKey[] = [];
  let base = "";
  let open = "{";
  let close = "}";
  let isList = false;
  // what to call it without a prototype
  let type = "Object";
  let items: ((level: number) => string[]) | undefined;
  let recognized = true;

  if (isModuleNamespace(value)) {
    // (the engine's: an object like any other)
    constructor = null;
    type = tag = "Module";
    open = "[Module: null prototype] {";
    const names = Object.keys(value).sort();
    items = (level) => names.map((name) => formatExport(ctx, value, level, name));
  } else if (Array.isArray(value)) {
    keys = extraKeysOf(value, ctx.showHidden);
    open = `${constructor !== "Array" || tag !== "" ? prefixOf(constructor, tag, "Array", `(${value.length})`) : ""}[`;
    close = "]";
    if (value.length === 0 && isEmpty()) return `${open}]`;
    isList = true;
    type = "Array";
    items = (level) => formatArray(ctx, value, level);
  } else if (is("Set")) {
    const size = PROBES.Set(value) as number;
    type = "Set";
    keys = keysOf(value, ctx.showHidden);
    open = `${prefixOf(constructor, tag, "Set", `(${size})`)}{`;
    if (size === 0 && isEmpty()) return `${open}}`;
    items = (level) => formatItems(ctx, size, Set.prototype.values.call(value), (item) => formatValue(ctx, item, level));
  } else if (is("Map")) {
    const size = PROBES.Map(value) as number;
    type = "Map";
    keys = keysOf(value, ctx.showHidden);
    open = `${prefixOf(constructor, tag, "Map", `(${size})`)}{`;
    if (size === 0 && isEmpty()) return `${open}}`;
    items = (level) => formatEntries(ctx, size, Map.prototype.entries.call(value), level);
  } else if (ArrayBuffer.isView(value) && typedArrayName(value) !== undefined) {
    if (Buffer.isBuffer(value)) return inspectBuffer(value as unknown as Uint8Array);
    const list = value as unknown as ArrayLike<number | bigint>;
    type = typedArrayName(value);
    keys = extraKeysOf(list, ctx.showHidden);
    open = `${prefixOf(constructor, tag, type, `(${list.length})`)}[`;
    close = "]";
    if (list.length === 0 && keys.length === 0 && !ctx.showHidden) return `${open}]`;
    isList = true;
    items = (level) => formatTypedArray(ctx, list, level);
  } else {
    recognized = false;
  }

  if (!recognized) {
    keys = keysOf(value, ctx.showHidden);
    let state: object | null;
    if (typeof value === "function") {
      base = functionBase(ctx, value, constructor, tag);
      if (isEmpty()) return ctx.stylize(base, "special");
    } else if (constructor === "Object") {
      if (kind === "Arguments" && tag === "") open = "[Arguments] {";
      else if (tag !== "") open = `${prefixOf(constructor, tag, "Object")}{`;
      if (isEmpty()) return `${open}}`;
    } else if (is("RegExp")) {
      base = RegExp.prototype.toString.call(noPrototype ? new RegExp(value) : value);
      const prefix = prefixOf(constructor, tag, "RegExp");
      if (prefix !== "RegExp ") base = prefix + base;
      if (isEmpty() || tooDeep) return ctx.stylize(base, "regexp");
    } else if (is("Date")) {
      const time = PROBES.Date(value) as number;
      base = Number.isNaN(time) ? "Invalid Date" : new Date(time).toISOString();
      const prefix = prefixOf(constructor, tag, "Date");
      if (prefix !== "Date ") base = prefix + base;
      if (isEmpty()) return ctx.stylize(base, "date");
    } else if (isError(value)) {
      base = formatError(ctx, value, constructor, tag, keys);
      if (isEmpty()) return base;
    } else if (is("ArrayBuffer") || is("SharedArrayBuffer")) {
      const prefix = prefixOf(constructor, tag, is("ArrayBuffer") ? "ArrayBuffer" : "SharedArrayBuffer");
      if (!inTypedArray) items = () => [formatBytes(ctx, value)];
      else if (isEmpty()) return `${prefix}{ byteLength: ${formatNumber(ctx, value.byteLength)} }`;
      open = `${prefix}{`;
      keys.unshift("byteLength");
    } else if (ArrayBuffer.isView(value)) {
      open = `${prefixOf(constructor, tag, "DataView")}{`;
      keys.unshift("byteLength", "byteOffset", "buffer");
    } else if (value instanceof Promise || kind === "Promise") {
      if ("_syncResolved" in value) {
        // the engine's own
        constructor = "Promise";
        keys = keys.filter((key) => !/^_(?:sync|lazy)/.test(String(key)));
      }
      open = `${prefixOf(constructor, tag, "Promise")}{`;
      items = (level) => [formatPromise(ctx, value, level)];
    } else if (is("WeakSet") || is("WeakMap")) {
      open = `${prefixOf(constructor, tag, is("WeakSet") ? "WeakSet" : "WeakMap")}{`;
      items = () => [ctx.stylize("<items unknown>", "special")];
    } else if (kind === "Module" && noPrototype) {
      // the browser's
      open = `${prefixOf(constructor, tag, "Module")}{`;
      const names = keys;
      keys = [];
      items = (level) => names.map((name) => formatExport(ctx, value, level, name));
    } else if ((state = platformState(kind, value)) !== null) {
      if (tooDeep) return ctx.stylize(`[${kind}]`, "special");
      const view = state instanceof Map ? formatSearchParams(ctx, state) : formatValue(ctx, state, level);
      return `${constructor ?? kind} ${view}`;
    } else {
      const boxed = ["Number", "String", "Boolean", "BigInt", "Symbol"].find(is);
      if (boxed) {
        // the characters of a string are in the text already
        if (boxed === "String") keys.splice(0, value.length);
        base = boxedBase(ctx, value, boxed, constructor, tag, keys);
        if (isEmpty()) return base;
      } else {
        open = `${prefixOf(constructor, tag, "Object")}{`;
        if (isEmpty()) return `${open}}`;
      }
    }
  }

  if (tooDeep) {
    const name = prefixOf(constructor, tag, type).slice(0, -1);
    return ctx.stylize(constructor === null ? name : `[${name}]`, "special");
  }
  level++;

  ctx.seen.push(value);
  ctx.currentDepth = level;
  const { indent } = ctx;
  const output: string[] = [];
  try {
    if (items) output.push(...items(level));
    for (const key of keys) output.push(formatProperty(ctx, value, level, key, false));
    if (inherited) output.push(...inherited);
  } catch (err) {
    if (!(err instanceof RangeError && /call stack/i.test(err.message))) throw err;
    ctx.seen.pop();
    ctx.indent = indent;
    const name = prefixOf(constructor, tag, type).slice(0, -1);
    return ctx.stylize(`[${name}: Inspection interrupted prematurely. Maximum call stack size exceeded.]`, "special");
  }
  ctx.seen.pop();

  const index = ctx.circular?.get(value);
  if (index !== undefined) {
    const reference = ctx.stylize(`<ref *${index}>`, "special");
    if (ctx.compact === true) open = `${reference} ${open}`;
    else base = base === "" ? reference : `${reference} ${base}`;
  }

  if (ctx.sorted) {
    const compare = ctx.sorted === true ? undefined : ctx.sorted;
    if (!isList) output.sort(compare);
    else output.push(...output.splice(output.length - keys.length).sort(compare));
  }

  const text = joinLines(ctx, output, base, open, close, isList, level, value);
  // something huge: only the minimum of the rest
  ctx.written[ctx.indent] = (ctx.written[ctx.indent] ?? 0) + text.length;
  if (ctx.written[ctx.indent] > 2 ** 27) ctx.depth = -1;
  return text;
}

const MAX_BUFFER_BYTES = 50;

function inspectBuffer(bytes: Uint8Array): string {
  const more = bytes.length - MAX_BUFFER_BYTES;
  return `<Buffer ${hex(bytes.subarray(0, MAX_BUFFER_BYTES))}${more > 0 ? ` ... ${more} more byte${plural(more)}` : ""}>`;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(" ");

function formatBytes(ctx: Context, buffer: ArrayBuffer): string {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(buffer);
  } catch {
    return ctx.stylize("(detached)", "special");
  }
  const shown = Math.min(Math.max(0, ctx.maxArrayLength), bytes.length);
  const more = bytes.length - shown;
  const text = hex(bytes.subarray(0, shown)) + (more > 0 ? ` ... ${more} more byte${plural(more)}` : "");
  return `${ctx.stylize("[Uint8Contents]", "special")}: <${text}>`;
}

function formatItems<T>(ctx: Context, size: number, values: Iterable<T>, format: (item: T) => string): string[] {
  const shown = Math.min(Math.max(0, ctx.maxArrayLength), size);
  const output: string[] = [];
  ctx.indent += 2;
  if (shown > 0) {
    for (const item of values) {
      output.push(format(item));
      if (output.length === shown) break;
    }
  }
  ctx.indent -= 2;
  if (size > shown) output.push(moreItems(size - shown));
  return output;
}

const formatEntries = (ctx: Context, size: number, entries: Iterable<[unknown, unknown]>, level: number): string[] =>
  formatItems(ctx, size, entries, ([key, value]) => `${formatValue(ctx, key, level)} => ${formatValue(ctx, value, level)}`);

function formatSearchParams(ctx: Context, params: Map<unknown, unknown>): string {
  const entries = [...params].map(([key, value]) => `${formatPrimitive(ctx, key)} => ${formatPrimitive(ctx, value)}`);
  if (entries.length === 0) return "{}";
  const text = entries.join(", ");
  return widthOf(text, ctx.colors) > ctx.breakLength
    ? indented(ctx, `{\n  ${entries.join(",\n  ")} }`)
    : `{ ${text} }`;
}

function formatPromise(ctx: Context, value: any, level: number): string {
  if (value._syncResolved !== true && value._syncRejected !== true) return ctx.stylize("<pending>", "special");
  ctx.indent += 2;
  const text = formatValue(ctx, value._syncResolved ? value._syncValue : value._syncError, level);
  ctx.indent -= 2;
  return value._syncResolved ? text : `${ctx.stylize("<rejected>", "special")} ${text}`;
}

function formatTypedArray(ctx: Context, value: any, level: number): string[] {
  const shown = Math.min(Math.max(0, ctx.maxArrayLength), value.length);
  const output = Array.from({ length: shown }, (_, i) => formatNumber(ctx, value[i]));
  if (value.length > shown) output.push(moreItems(value.length - shown));
  if (ctx.showHidden) {
    ctx.indent += 2;
    for (const key of ["BYTES_PER_ELEMENT", "length", "byteLength", "byteOffset", "buffer"]) {
      output.push(`[${key}]: ${formatValue(ctx, value[key], level, true)}`);
    }
    ctx.indent -= 2;
  }
  return output;
}

function formatArray(ctx: Context, value: unknown[], level: number): string[] {
  const shown = Math.min(Math.max(0, ctx.maxArrayLength), value.length);
  const output: string[] = [];
  let i = 0;
  for (; i < value.length && output.length < shown; i++) {
    const property = Object.getOwnPropertyDescriptor(value, i);
    if (property) {
      output.push(formatProperty(ctx, value, level, String(i), true, property));
      continue;
    }
    const start = i;
    // (by its keys, as it may be very long and have next to nothing in it)
    const next = Object.keys(value).find((key) => Number(key) > start);
    i = next !== undefined && isIndex(next) ? Number(next) : value.length;
    output.push(ctx.stylize(`<${i - start} empty item${plural(i - start)}>`, "undefined"));
    i--;
  }
  if (i < value.length) output.push(moreItems(value.length - i));
  return output;
}

function formatExport(ctx: Context, value: any, level: number, name: PropertyKey): string {
  let current: unknown;
  try {
    current = value[name];
  } catch {
    // it has no value yet
    const text = formatProperty(ctx, { [name]: "" }, level, name, false);
    return text.slice(0, text.lastIndexOf(" ") + 1) + ctx.stylize("<uninitialized>", "special");
  }
  return formatProperty(ctx, value, level, name, false, { value: current, enumerable: true });
}

function formatProperty(
  ctx: Context,
  value: any,
  level: number,
  key: PropertyKey,
  isItem: boolean,
  property: PropertyDescriptor = Object.getOwnPropertyDescriptor(value, key) ?? { value: value[key], enumerable: true },
  original: unknown = value,
): string {
  let text: string;
  let space = " ";
  if (property.value !== undefined) {
    const indent = ctx.compact !== true || isItem ? 2 : 3;
    ctx.indent += indent;
    text = formatValue(ctx, property.value, level);
    if (indent === 3 && ctx.breakLength < widthOf(text, ctx.colors)) space = `\n${" ".repeat(ctx.indent)}`;
    ctx.indent -= indent;
  } else if (property.get !== undefined) {
    text = formatGetter(ctx, property, level, original);
  } else if (property.set !== undefined) {
    text = ctx.stylize("[Setter]", "special");
  } else {
    text = ctx.stylize("undefined", "undefined");
  }
  if (isItem) return text;

  let name: string;
  if (typeof key === "symbol") {
    name = `[${ctx.stylize(key.toString().replace(RE_ESCAPE_QUOTE, escapeCharacter), "symbol")}]`;
  } else if (key === "__proto__") {
    name = "['__proto__']";
  } else if (property.enumerable === false) {
    name = `[${String(key).replace(RE_ESCAPE_QUOTE, escapeCharacter)}]`;
  } else if (/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(String(key))) {
    name = ctx.stylize(String(key), "name");
  } else {
    name = ctx.stylize(quote(String(key)), "string");
  }
  return `${name}:${space}${text}`;
}

function formatGetter(ctx: Context, { get, set }: PropertyDescriptor, level: number, original: unknown): string {
  const label = set !== undefined ? "Getter/Setter" : "Getter";
  const special = (text: string): string => ctx.stylize(text, "special");
  const wanted = ctx.getters === true || ctx.getters === (set === undefined ? "get" : "set");
  if (!wanted) return special(`[${label}]`);
  try {
    const value = get!.call(original);
    ctx.indent += 2;
    const text =
      value !== null && typeof value === "object"
        ? `${special(`[${label}]`)} ${formatValue(ctx, value, level)}`
        : `${special(`[${label}:`)} ${value === null ? ctx.stylize("null", "null") : formatPrimitive(ctx, value)}${special("]")}`;
    ctx.indent -= 2;
    return text;
  } catch (err) {
    return `${special(`[${label}:`)} <Inspection threw (${(err as Error)?.message})>${special("]")}`;
  }
}

function functionBase(ctx: Context, value: Function, constructor: string | null, tag: string): string {
  const source = Function.prototype.toString.call(value);
  // (a function may be called `class`-something: `classes() {}`)
  if (/^class(?![\w$])/.test(source) && source.endsWith("}")) {
    const name = (hasOwn(value, "name") && value.name) || "(anonymous)";
    let text = `class ${String(name)}`;
    if (constructor !== "Function" && constructor !== null) text += ` [${constructor}]`;
    if (tag !== "" && constructor !== tag) text += ` [${tag}]`;
    if (constructor === null) text += " extends [null prototype]";
    else if (Object.getPrototypeOf(value).name) text += ` extends ${Object.getPrototypeOf(value).name}`;
    return `[${text}]`;
  }
  const kind = kindOf(value);
  const type = /^(?:Async)?(?:Generator)?Function$/.test(kind) ? kind : "Function";
  let text = `[${type}${constructor === null ? " (null prototype)" : ""}`;
  const name: unknown = value.name;
  text += name === "" ? " (anonymous)]" : `: ${typeof name === "string" ? name : formatValue(ctx, name, 0)}]`;
  if (constructor !== type && constructor !== null) text += ` ${constructor}`;
  if (tag !== "" && constructor !== tag) text += ` [${tag}]`;
  return text;
}

function boxedBase(ctx: Context, value: object, type: string, constructor: string | null, tag: string, keys: unknown[]): string {
  let text = `[${type}`;
  if (type !== constructor) text += constructor === null ? " (null prototype)" : ` (${constructor})`;
  text += `: ${formatPrimitive(ctx, PROBES[type](value), plain)}]`;
  if (tag !== "" && tag !== constructor) text += ` [${tag}]`;
  return keys.length !== 0 ? text : ctx.stylize(text, type.toLowerCase());
}

// ── Errors ──

/** Its stack, and in `keys` the properties to list below it. */
function formatError(ctx: Context, err: Error, constructor: string | null, tag: string, keys: PropertyKey[]): string {
  let stack = withFullMessage(errorStack(err), err);
  const read = (name: string): unknown => {
    try {
      return (err as any)[name];
    } catch {
      return undefined;
    }
  };
  const message = read("message");
  const name = read("name") ?? "Error";

  if (!ctx.showHidden) {
    // only what the stack doesn't show
    for (const key of ["stack", "message", "name"]) {
      const at = keys.indexOf(key);
      if (at === -1) continue;
      const value = read(key);
      if (key === "stack" || typeof value !== "string" || stack.includes(value)) keys.splice(at, 1);
    }
  }
  if ("cause" in err && !keys.includes("cause")) keys.push("cause");
  if (Array.isArray(read("errors")) && !keys.includes("errors")) keys.push("errors");

  stack = withClassName(stack, constructor, name, tag);

  // in brackets when it has no frames
  const at = typeof message === "string" && message !== "" ? stack.indexOf(message) : -1;
  const framesAt = stack.indexOf("\n    at", at === -1 ? 0 : at + (message as string).length);
  if (framesAt === -1) {
    stack = `[${stack}]`;
  } else {
    const frames = withoutFramesOfCause(ctx, stack.slice(framesAt + 1).split("\n"), read("cause"));
    stack = `${stack.slice(0, framesAt)}\n${frames.join("\n")}`;
  }
  return indented(ctx, stack);
}

// `class NotFound extends Error` keeps the name "Error" unless it sets one.
// Node shows the class too: "NotFound [Error]: message".
function withClassName(stack: string, constructor: string | null, name: unknown, tag: string): string {
  if (typeof name !== "string") {
    return stack.replace(String(name), `${String(name)} [${prefixOf(constructor, tag, "Error").slice(0, -1)}]`);
  }
  let { length } = name;
  const isUsual = name.endsWith("Error") && stack.startsWith(name) && /^(?:$|[:\n])/.test(stack.slice(length));
  if (constructor !== null && !isUsual) return stack;

  let fallback = "Error";
  if (constructor === null) {
    const start = /^([A-Z][a-z_ A-Z0-9[\]()-]+)(?::|\n {4}at)/.exec(stack) ?? /^([a-z_A-Z0-9-]*Error)$/.exec(stack);
    length = start?.[1].length ?? 0;
    fallback = start?.[1] || "Error";
  }
  const prefix = prefixOf(constructor, tag, fallback).slice(0, -1);
  if (name === prefix) return stack;
  if (!prefix.includes(name)) return `${prefix} [${name}]${stack.slice(length)}`;
  return length === 0 ? `${prefix}: ${stack}` : prefix + stack.slice(length);
}

/** Without the frames that the stack of its cause shows too. */
function withoutFramesOfCause(ctx: Context, frames: string[], cause: unknown): string[] {
  if (!isError(cause)) return frames;
  const stack = errorStack(cause);
  const start = stack.indexOf("\n    at");
  if (start === -1) return frames;
  const others = stack.slice(start + 1).split("\n");
  for (let i = 0; i < frames.length - 3; i++) {
    const at = others.indexOf(frames[i]);
    if (at === -1) continue;
    let same = 1;
    while (i + same < frames.length && at + same < others.length && frames[i + same] === others[at + same]) same++;
    if (same > 3) {
      const skipped = `    ... ${same - 2} lines matching cause stack trace ...`;
      frames.splice(i + 1, same - 2, ctx.stylize(skipped, "undefined"));
      break;
    }
  }
  return frames;
}

// ── Lines ──

/** Puts the parts of an object on one line, or on several. */
function joinLines(
  ctx: Context,
  output: string[],
  base: string,
  open: string,
  close: string,
  isList: boolean,
  level: number,
  value?: unknown[],
): string {
  const start = base === "" ? "" : `${base} `;
  if (ctx.compact === true) {
    if (fits(ctx, output, 0, base)) return `${open}${base === "" ? "" : ` ${base}`} ${output.join(", ")} ${close}`;
    const indent = " ".repeat(ctx.indent);
    const first = base === "" && open.length === 1 ? " " : `${base === "" ? "" : ` ${base}`}\n${indent}  `;
    return `${open}${first}${output.join(`,\n${indent}  `)} ${close}`;
  }
  if (typeof ctx.compact === "number" && ctx.compact >= 1) {
    const count = output.length;
    if (isList && count > 6) output = inColumns(ctx, output, value);
    // the innermost objects share a line, as long as it isn't a long one
    if (ctx.currentDepth - level < ctx.compact && count === output.length) {
      if (fits(ctx, output, output.length + ctx.indent + open.length + base.length + 10, base)) {
        const line = output.join(", ");
        if (!line.includes("\n")) return `${start}${open} ${line} ${close}`;
      }
    }
  }
  const indent = `\n${" ".repeat(ctx.indent)}`;
  return `${start}${open}${indent}  ${output.join(`,${indent}  `)}${indent}${close}`;
}

function fits(ctx: Context, output: string[], start: number, base: string): boolean {
  let length = output.length + start;
  if (length + output.length > ctx.breakLength) return false;
  for (const text of output) {
    length += ctx.colors ? stripVTControlCharacters(text).length : text.length;
    if (length > ctx.breakLength) return false;
  }
  return !base.includes("\n");
}

/** Lays out the items of a list in columns, when they are about as long. */
function inColumns(ctx: Context, output: string[], value?: unknown[]): string[] {
  // (without "... more items")
  const hasMore = ctx.maxArrayLength < output.length;
  const count = output.length - (hasMore ? 1 : 0);
  const widths: number[] = [];
  let total = 0;
  let longest = 0;
  for (let i = 0; i < count; i++) {
    const width = widthOf(output[i], ctx.colors);
    widths.push(width);
    total += width + 2;
    longest = Math.max(longest, width);
  }
  const widest = longest + 2;
  if (widest * 3 + ctx.indent >= ctx.breakLength || (total / widest <= 5 && longest > 6)) return output;

  // about a square, with characters 2.5 times as high as they are wide
  const biased = Math.max(widest - 3 - Math.sqrt(widest - total / output.length), 1);
  const columns = Math.min(
    Math.round(Math.sqrt(2.5 * biased * count) / biased),
    Math.floor((ctx.breakLength - ctx.indent) / widest),
    (ctx.compact as number) * 4,
    15,
  );
  if (columns <= 1) return output;

  const columnWidths: number[] = [];
  for (let i = 0; i < columns; i++) {
    let width = 0;
    for (let j = i; j < count; j += columns) width = Math.max(width, widths[j]);
    columnWidths.push(width + 2);
  }
  // numbers to the right
  let right = true;
  if (value !== undefined) {
    for (let i = 0; i < output.length && right; i++) right = typeof value[i] === "number" || typeof value[i] === "bigint";
  }

  const lines: string[] = [];
  for (let i = 0; i < count; i += columns) {
    const end = Math.min(i + columns, count);
    let line = "";
    for (let j = i; j < end; j++) {
      const isLast = j === end - 1;
      const cell = isLast ? output[j] : `${output[j]}, `;
      const padding = " ".repeat(Math.max(columnWidths[j - i] - widths[j] - 2, 0));
      line += right ? padding + cell : isLast ? cell : cell + padding;
    }
    lines.push(line);
  }
  if (hasMore) lines.push(output[count]);
  return lines;
}

// ── inspect ──

export function inspect(value: unknown, options?: InspectOptions | boolean | null, depth?: number | null, useColors?: boolean): string {
  const ctx: Context = {
    ...defaultOptions,
    maxArrayLength: defaultOptions.maxArrayLength ?? Infinity,
    maxStringLength: defaultOptions.maxStringLength ?? Infinity,
    stylize: plain,
    seen: [],
    indent: 0,
    currentDepth: 0,
    written: {},
  };
  // inspect(value, showHidden, depth, colors) is the old way
  if (depth !== undefined) ctx.depth = depth;
  if (useColors !== undefined) ctx.colors = useColors;
  if (typeof options === "boolean") {
    ctx.showHidden = options;
  } else if (options) {
    for (const key of Object.keys(options)) {
      if (key in defaultOptions || key === "stylize") (ctx as any)[key] = (options as any)[key];
      else ctx.userOptions ??= options;
    }
    ctx.maxArrayLength ??= Infinity;
    ctx.maxStringLength ??= Infinity;
  }
  if (ctx.colors) ctx.stylize = inColor;
  return formatValue(ctx, value, 0);
}

inspect.custom = customInspect;
inspect.colors = colors;
inspect.styles = styles;
inspect.defaultOptions = defaultOptions;
Object.defineProperty(inspect, "defaultOptions", {
  get: () => defaultOptions,
  set: (options: unknown) => {
    checkOptions(options, "options");
    Object.assign(defaultOptions, options);
  },
});

function checkOptions(options: unknown, name: string): void {
  if (options !== null && typeof options === "object") return;
  const received = options == null ? String(options) : `type ${typeof options} (${String(options)})`;
  throw Object.assign(new TypeError(`The "${name}" argument must be of type object. Received ${received}`), {
    code: "ERR_INVALID_ARG_TYPE",
  });
}

// ── format ──

/** Whether String(value) says nothing that inspect doesn't say better. */
function hasBuiltInToString(value: any): boolean {
  const converts = (object: object): boolean => hasOwn(object, "toString") || hasOwn(object, Symbol.toPrimitive);
  if (typeof value.toString !== "function" && typeof value[Symbol.toPrimitive] !== "function") return true;
  let object = value;
  while (object !== null && !converts(object)) object = Object.getPrototypeOf(object);
  if (object === value || object === null) return false;
  const type = Object.getOwnPropertyDescriptor(object, "constructor")?.value;
  return typeof type === "function" && BUILT_INS.has(type.name);
}

function toJson(value: unknown): string {
  try {
    return String(JSON.stringify(value));
  } catch (err) {
    if (err instanceof TypeError && /circular|cyclic/i.test(err.message)) return "[Circular]";
    throw err;
  }
}

function fillIn(type: string, value: any, options?: InspectOptions): string {
  const number = (converted: number | bigint): string =>
    numberText(converted, options?.numericSeparator ?? defaultOptions.numericSeparator);
  switch (type) {
    case "s":
      if (typeof value === "number" || typeof value === "bigint") return number(value);
      return typeof value !== "object" || value === null || !hasBuiltInToString(value)
        ? String(value)
        : inspect(value, { ...options, compact: 3, colors: false, depth: 0 });
    case "j":
      return toJson(value);
    case "O":
      return inspect(value, options);
    case "o":
      return inspect(value, { ...options, showHidden: true, showProxy: true, depth: 4 });
    case "c":
      // CSS, for a browser's console
      return "";
    default:
      if (typeof value === "symbol") return "NaN";
      if (typeof value === "bigint" && type !== "f") return number(value);
      return number(type === "d" ? Number(value) : type === "i" ? parseInt(value, 10) : parseFloat(value));
  }
}

function formatArguments(options: InspectOptions | undefined, args: unknown[]): string {
  let next = 0;
  let text = "";
  const [first] = args;
  if (typeof first === "string") {
    next = 1;
    text =
      args.length === 1
        ? first
        : first.replace(/%([sdifjoOc%])/g, (token, type: string) => {
            if (type === "%") return "%";
            return next < args.length ? fillIn(type, args[next++], options) : token;
          });
  }
  for (; next < args.length; next++) {
    const value = args[next];
    if (next > 0) text += " ";
    text += typeof value === "string" ? value : inspect(value, options);
  }
  return text;
}

export function format(...args: unknown[]): string {
  return formatArguments(undefined, args);
}

/** format() with inspect options first (the `debug` package logs through it). */
export function formatWithOptions(options: unknown, ...args: unknown[]): string {
  checkOptions(options, "inspectOptions");
  return formatArguments(options as InspectOptions, args);
}
