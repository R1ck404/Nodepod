// Node's console, for `new Console(stdout, stderr)` and for the `console` of
// the scripts that run here (see createConsole).

import { errorStack } from "../helpers/error-stack.js";
import { format, inspect, stripVTControlCharacters } from "./inspect.js";

/** Prints a line for one of the methods "log", "info", "debug", "dir", "warn" or "error". */
export type PrintLine = (method: string, args: unknown[]) => void;

interface ConsoleState {
  print: PrintLine;
  /** what a group puts before its lines */
  indent: string;
  groupIndentation: number;
  counts: Map<string, number>;
  /** start times */
  timers: Map<string, number>;
  /** for a label that isn't there, or already is */
  warn: (message: string) => void;
  clear: () => void;
}

const states = new WeakMap<object, ConsoleState>();

interface Writable {
  write: (text: string) => void;
}

interface ConsoleOptions {
  stdout: Writable;
  stderr?: Writable;
  groupIndentation?: number;
}

export interface Console {
  log(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  trace(...args: unknown[]): void;
  assert(value?: unknown, ...args: unknown[]): void;
  dir(value: unknown, options?: object): void;
  dirxml(...args: unknown[]): void;
  table(data: unknown, properties?: readonly string[]): void;
  count(label?: string): void;
  countReset(label?: string): void;
  time(label?: string): void;
  timeLog(label?: string, ...args: unknown[]): void;
  timeEnd(label?: string): void;
  group(...label: unknown[]): void;
  groupCollapsed(...label: unknown[]): void;
  groupEnd(): void;
  clear(): void;
}

interface ConsoleConstructor {
  new (stdout?: Writable | ConsoleOptions, stderr?: Writable): Console;
  (stdout?: Writable | ConsoleOptions, stderr?: Writable): Console;
  prototype: any;
}

export const Console = function Console(this: any, stdout?: any, stderr?: any) {
  if (!new.target) return new (Console as any)(stdout, stderr);
  const options: Partial<ConsoleOptions> = stdout && !("write" in stdout) ? stdout : { stdout, stderr };
  const out = options.stdout;
  const err = options.stderr ?? out;
  setUp(this, {
    groupIndentation: options.groupIndentation,
    print: (method, args) => {
      const stream = method === "warn" || method === "error" ? err : out;
      if (stream) stream.write(format(...args) + "\n");
      else (globalThis.console as any)[method](...args);
    },
  });
} as unknown as ConsoleConstructor;

/** The `console` of a script. */
export function createConsole(
  print: PrintLine,
  process: {
    emitWarning?: (message: string) => void;
    env?: Record<string, string | undefined>;
    stdout?: { isTTY?: boolean; write: (text: string) => unknown };
  },
): Console {
  const created = setUp(Object.create(Console.prototype), {
    print,
    warn: (message) => process.emitWarning?.(message),
    clear: () => {
      // to the top left, and erase from there
      if (process.stdout?.isTTY && process.env?.TERM !== "dumb") process.stdout.write("\x1b[1;1H\x1b[0J");
    },
  });
  return Object.assign(created, { Console });
}

function setUp(target: any, state: Partial<ConsoleState> & { print: PrintLine }): Console {
  states.set(target, {
    print: state.print,
    indent: "",
    groupIndentation: state.groupIndentation ?? 2,
    counts: new Map(),
    timers: new Map(),
    warn: state.warn ?? (() => {}),
    clear: state.clear ?? (() => {}),
  });
  // so they work on their own (`const { log } = console`), also those that a
  // subclass overrides
  for (const name of Object.keys(methods)) {
    const bound = target[name].bind(target);
    Object.defineProperty(bound, "name", { value: name });
    target[name] = bound;
  }
  return target;
}

function printLine(target: Console, method: string, args: unknown[]): void {
  const { print, indent } = states.get(target)!;
  print(method, indent === "" ? args : [indent + format(...args).replaceAll("\n", "\n" + indent)]);
}

function elapsed(target: Console, method: string, label: string): string | null {
  const { timers, warn } = states.get(target)!;
  const start = timers.get(label);
  if (start !== undefined) return formatTime(performance.now() - start);
  warn(`No such label '${label}' for console.${method}()`);
  return null;
}

const methods: Omit<Console, never> & ThisType<Console> & Record<string, (...args: any[]) => void> = {
  log(...args) { printLine(this, "log", args); },
  info(...args) { printLine(this, "info", args); },
  debug(...args) { printLine(this, "debug", args); },
  warn(...args) { printLine(this, "warn", args); },
  error(...args) { printLine(this, "error", args); },

  trace(...args) {
    const err = new Error(format(...args));
    err.name = "Trace";
    (Error as any).captureStackTrace?.(err, methods.trace);
    this.error(errorStack(err));
  },
  assert(value, ...args) {
    if (value) return;
    if (typeof args[0] === "string") args[0] = `Assertion failed: ${args[0]}`;
    else args.unshift("Assertion failed");
    this.warn(...args);
  },
  dir(value, options) {
    printLine(this, "dir", [inspect(value, { customInspect: false, ...options })]);
  },
  dirxml(...args) { this.log(...args); },
  table(data, properties) {
    if (data === null || typeof data !== "object") this.log(data);
    else this.log(tableOf(data, properties));
  },

  count(label = "default") {
    const { counts } = states.get(this)!;
    label = `${label}`;
    const count = (counts.get(label) ?? 0) + 1;
    counts.set(label, count);
    this.log(`${label}: ${count}`);
  },
  countReset(label = "default") {
    const { counts, warn } = states.get(this)!;
    if (!counts.delete(`${label}`)) warn(`Count for '${label}' does not exist`);
  },

  time(label = "default") {
    const { timers, warn } = states.get(this)!;
    label = `${label}`;
    if (timers.has(label)) warn(`Label '${label}' already exists for console.time()`);
    else timers.set(label, performance.now());
  },
  timeLog(label = "default", ...args) {
    const time = elapsed(this, "timeLog", `${label}`);
    if (time !== null) this.log("%s: %s", `${label}`, time, ...args);
  },
  timeEnd(label = "default") {
    const time = elapsed(this, "timeEnd", `${label}`);
    if (time === null) return;
    this.log("%s: %s", `${label}`, time);
    states.get(this)!.timers.delete(`${label}`);
  },

  group(...label) {
    if (label.length > 0) this.log(...label);
    const state = states.get(this)!;
    state.indent += " ".repeat(state.groupIndentation);
  },
  groupCollapsed(...label) { this.group(...label); },
  groupEnd() {
    const state = states.get(this)!;
    state.indent = state.indent.slice(state.groupIndentation);
  },

  clear() { states.get(this)!.clear(); },
  // these only do something in an inspector
  profile() {},
  profileEnd() {},
  timeStamp() {},
};
Object.assign(Console.prototype, methods);

const pad = (value: number | string): string => `${value}`.padStart(2, "0");

function formatTime(ms: number): string {
  if (ms < 1000) return `${Number(ms.toFixed(3))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(3)}s`;
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const [seconds, rest] = ((ms % 60_000) / 1000).toFixed(3).split(".");
  const whole = hours > 0 ? `${hours}:${pad(minutes)}` : minutes;
  return `${whole}:${pad(seconds)}.${rest} (${hours > 0 ? "h:m" : ""}m:ss.mmm)`;
}

function tableOf(data: object, properties?: readonly string[]): string {
  const cell = (value: unknown): string => {
    const isLarge = value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 2;
    return inspect(value, { depth: isLarge ? -1 : 0, maxArrayLength: 3, breakLength: Infinity });
  };
  if (data instanceof Map) {
    const entries = [...data];
    return drawTable(
      ["(iteration index)", "Key", "Values"],
      [entries.map((_, i) => `${i}`), entries.map(([key]) => cell(key)), entries.map(([, value]) => cell(value))],
    );
  }
  if (data instanceof Set) {
    const values = [...data];
    return drawTable(["(iteration index)", "Values"], [values.map((_, i) => `${i}`), values.map(cell)]);
  }

  const rows = Object.keys(data);
  // by the name of a property, in the order they turn up
  const columns = new Map<string, string[]>();
  const values: string[] = [];
  rows.forEach((row, i) => {
    const item = (data as Record<string, unknown>)[row];
    if (item === null || (typeof item !== "object" && typeof item !== "function")) {
      values[i] = cell(item);
      return;
    }
    for (const key of properties ?? Object.keys(item)) {
      let column = columns.get(key);
      if (!column) columns.set(key, (column = []));
      column[i] = Object.hasOwn(item, key) ? cell((item as Record<string, unknown>)[key]) : "";
    }
  });
  const head = ["(index)", ...columns.keys()];
  const body = [rows, ...columns.values()];
  if (values.length > 0) {
    head.push("Values");
    body.push(values);
  }
  return drawTable(head, body);
}

function drawTable(head: string[], columns: string[][]): string {
  const widths = head.map((name, i) =>
    columns[i].reduce((width, text) => Math.max(width, widthOf(text)), widthOf(name)),
  );
  const line = (left: string, middle: string, right: string): string =>
    left + widths.map((width) => "─".repeat(width + 2)).join(middle) + right;
  const row = (cells: string[]): string =>
    `│ ${cells.map((text, i) => text + " ".repeat(widths[i] - widthOf(text))).join(" │ ")} │`;
  return [
    line("┌", "┬", "┐"),
    row(head),
    line("├", "┼", "┤"),
    ...columns[0].map((_, i) => row(columns.map((column) => column[i] ?? ""))),
    line("└", "┴", "┘"),
  ].join("\n");
}

const RE_NO_WIDTH = /[\p{Mn}\p{Me}\p{Cf}\p{Cc}]/gu;
const RE_WIDE =
  /[\p{Emoji_Presentation}\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97C\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6B\uFF01-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/gu;

/** The columns a text takes in a terminal. */
function widthOf(text: string): number {
  const visible = stripVTControlCharacters(text).normalize("NFC").replace(RE_NO_WIDTH, "");
  // one of 2 columns becomes 2 characters, also where it was 1 already
  return visible.replace(RE_WIDE, "  ").length;
}
