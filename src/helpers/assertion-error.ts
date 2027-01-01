// assert.AssertionError, whose message shows what differs. Ported from Node.js
// (see THIRD-PARTY-NOTICES.md).

import { inspect } from "../polyfills/inspect.js";
import { requireObject } from "./argument-errors.js";
import { changesBetween, type Change } from "./array-diff.js";
import { withName } from "./class-names.js";
import { types } from "../polyfills/util-types.js";
import { shouldColorize } from "./terminal-colors.js";

export interface AssertionErrorOptions {
  message?: unknown;
  actual?: any;
  expected?: any;
  operator?: string;
  stackStartFn?: Function;
  /** The older name of stackStartFn. */
  stackStartFunction?: Function;
  /** What CallTracker found, each with a message of its own. */
  details?: { message: string; actual: unknown; expected: unknown; operator: string; stack: unknown }[];
  diff?: "simple" | "full";
}

const TITLES: Record<string, string> = {
  deepStrictEqual: "Expected values to be strictly deep-equal:",
  partialDeepStrictEqual: "Expected values to be partially and strictly deep-equal:",
  strictEqual: "Expected values to be strictly equal:",
  strictEqualObject: 'Expected "actual" to be reference-equal to "expected":',
  deepEqual: "Expected values to be loosely deep-equal:",
  notDeepStrictEqual: 'Expected "actual" not to be strictly deep-equal to:',
  notStrictEqual: 'Expected "actual" to be strictly unequal to:',
  notStrictEqualObject: 'Expected "actual" not to be reference-equal to "expected":',
  notDeepEqual: 'Expected "actual" not to be loosely deep-equal to:',
  notIdentical: "Values have same structure but are not reference-equal:",
};
/** These show the difference below a message of the caller too. */
const SHOW_DIFFERENCE = ["deepStrictEqual", "strictEqual", "partialDeepStrictEqual"];

const MAX_SHORT = 12;
const MAX_LONG = 512;
/** Of lines that are the same, how many are shown before the rest is left out. */
const MAX_SAME = 5;

/* ---------- colours ---------- */

const NO_COLORS = { blue: "", green: "", white: "", red: "", gray: "", hasColors: false };
const COLORS: typeof NO_COLORS = {
  blue: "\x1b[34m",
  green: "\x1b[32m",
  white: "\x1b[39m",
  red: "\x1b[31m",
  gray: "\x1b[90m",
  hasColors: true,
};
let colors = NO_COLORS;

/* ---------- the difference ---------- */

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** All that deepEqual compares, each on a line of its own. */
const show = (value: unknown): string =>
  inspect(value, {
    compact: false,
    customInspect: false,
    depth: 1000,
    maxArrayLength: Infinity,
    showHidden: false,
    showProxy: false,
    sorted: true,
    getters: true,
  });

/** For two short values: under each other, with a mark where texts part. */
function stacked(actual: string, expected: string): string {
  const text = `\n${colors.green}+${colors.white} ${actual}\n${colors.red}- ${colors.white}${expected}`;
  const { stderr } = (globalThis as any).process ?? {};
  if (actual.length + expected.length > (stderr?.isTTY ? stderr.columns : 80)) return text;
  let at = 0;
  while (at < actual.length && actual[at] === expected[at]) at++;
  // (not for the first two characters, where anyone sees it)
  return at >= 3 && at < actual.length ? `${text}\n${" ".repeat(at + 2)}^` : text;
}

/** For two texts when there are colours: as one, the changes in colour. */
function inColors(actual: string, expected: string): string {
  let text = "\n";
  for (const [operation, char] of changesBetween([...actual.split("")], [...expected.split("")])) {
    const color = operation === 1 ? colors.green : operation === -1 ? colors.red : colors.white;
    text += color + char + colors.white;
  }
  return text;
}

function lineByLine(changes: Change[], isPartial: boolean): { text: string; isCut: boolean } {
  const { white } = colors;
  let text = "\n";
  let isCut = false;
  let same = 0;
  changes.forEach(([operation, line], i) => {
    if (operation === 0) {
      if (same++ < MAX_SAME) text += `${white}  ${line}\n`;
      return;
    }
    // the last one before a change, or all when that is no longer
    if (same >= MAX_SAME + 3) {
      text += `${colors.blue}...${white}\n${white}  ${changes[i - 1][1]}\n`;
      isCut = true;
    } else {
      for (let back = same - MAX_SAME; back > 0; back--) text += `${white}  ${changes[i - back][1]}\n`;
    }
    same = 0;
    if (operation === -1) text += `${colors.red}-${white} ${line}\n`;
    else if (isPartial) text += `${colors.gray}${colors.hasColors ? " " : "+"} ${line}${white}\n`;
    else text += `${colors.green}+${white} ${line}\n`;
  });
  return { text: text.trimEnd(), isCut };
}

function describeDifference(actual: any, expected: any, operator: string, message: unknown, isFull: boolean): string {
  const [shownActual, shownExpected] = [show(actual), show(expected)];
  const [actualLines, expectedLines] = [shownActual.split("\n"), shownExpected.split("\n")];
  let title = TITLES[operator];
  let header = `${colors.green}+ actual${colors.white} ${colors.red}- expected${colors.white}`;
  let text: string;
  let isCut = false;
  const bothObjects = (isObject(actual) && isObject(expected)) || (typeof actual === "function" && typeof expected === "function");
  if (operator === "strictEqual" && bothObjects) title = TITLES.strictEqualObject;

  if (actualLines.length === 1 && expectedLines.length === 1 && !(isObject(actual) && isObject(expected))) {
    const quotes = (typeof actual === "string" ? 2 : 0) + (typeof expected === "string" ? 2 : 0);
    if (shownActual.length + shownExpected.length - quotes <= MAX_SHORT && (actual !== 0 || expected !== 0)) {
      text = `${shownActual} !== ${shownExpected}`;
      header = "";
    } else if (typeof actual === "string" && typeof expected === "string" && colors.hasColors) {
      text = inColors(shownActual, shownExpected);
      header = `${colors.green}actual${colors.white} ${colors.red}expected${colors.white}`;
    } else {
      text = stacked(shownActual, shownExpected);
    }
  } else if (shownActual === shownExpected) {
    title = TITLES.notIdentical;
    isCut = actualLines.length > 50 && !isFull;
    text = isCut ? `${actualLines.slice(0, 50).join("\n")}\n...}` : shownActual;
    header = "";
  } else {
    const isPartial = operator === "partialDeepStrictEqual";
    ({ text, isCut } = lineByLine(changesBetween(actualLines, expectedLines, isObject(actual)), isPartial));
    if (isPartial) {
      header = `${colors.gray}${colors.hasColors ? "" : "+ "}actual${colors.white} ${colors.red}- expected${colors.white}`;
    }
  }
  return `${message || title}\n${header}${isCut ? "\n... Skipped lines" : ""}\n${text}\n`;
}

/* ---------- the message ---------- */

/** One without a stack, which needn't be shown. */
function withoutStack(error: Error): object {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(error)), error);
  Object.defineProperty(copy, "message", { value: error.message });
  if (Object.hasOwn(error, "cause")) {
    const { cause } = error;
    Object.defineProperty(copy, "cause", {
      value: types.isNativeError(cause) || cause instanceof Error ? withoutStack(cause) : cause,
    });
  }
  return copy;
}

const cut = (text: string, length: number, isFull: boolean): string =>
  text.length > length && !isFull ? `${text.slice(0, length - 3)}...` : text;

function describe(actual: any, expected: any, operator: string | undefined, isFull: boolean): string {
  if (operator !== undefined && SHOW_DIFFERENCE.includes(operator)) {
    return describeDifference(actual, expected, operator, undefined, isFull);
  }
  if (operator === "notDeepStrictEqual" || operator === "notStrictEqual") {
    // (both are the same: one of them will do)
    const isReference = operator === "notStrictEqual" && (isObject(actual) || typeof actual === "function");
    const title = isReference ? TITLES.notStrictEqualObject : TITLES[operator];
    const lines = show(actual).split("\n");
    if (lines.length === 1) return `${title}${lines[0].length > 5 ? "\n\n" : " "}${lines[0]}`;
    if (lines.length > 50 && !isFull) lines.splice(46, Infinity, `${colors.blue}...${colors.white}`);
    return `${title}\n\n${lines.join("\n")}\n`;
  }
  const [shownActual, shownExpected] = [show(actual), show(expected)];
  if (operator === "notDeepEqual" && shownActual === shownExpected) {
    const text = `${TITLES.notDeepEqual}\n\n${shownActual}`;
    return text.length > 1024 && !isFull ? `${text.slice(0, 1021)}...` : text;
  }
  const [first, second] = [cut(shownActual, MAX_LONG, isFull), cut(shownExpected, MAX_LONG, isFull)];
  if (operator === "deepEqual") return `${TITLES.deepEqual}\n\n${first}\n\nshould loosely deep-equal\n\n${second}`;
  if (operator === "notDeepEqual") {
    return `Expected values not to be loosely deep-equal:\n\n${first}\n\nshould not loosely deep-equal\n\n${second}`;
  }
  return `${first} ${operator} ${second}`;
}

/** Up to ten lines, for when the error is shown. */
function shorten(text: string): string {
  const lines = text.split("\n", 11);
  if (lines.length > 10) return `${lines.slice(0, 10).join("\n")}\n...`;
  return text.length > MAX_LONG ? `${text.slice(MAX_LONG)}...` : text;
}

export class AssertionError extends Error {
  declare actual: any;
  declare expected: any;
  declare operator: string | undefined;
  declare generatedMessage: boolean;
  declare code: "ERR_ASSERTION";
  declare diff: "simple" | "full";

  constructor(options: AssertionErrorOptions) {
    requireObject(options, "options");
    const { message, operator, details, diff = "simple" } = options;
    let { actual, expected } = options;
    const isFull = diff === "full";
    colors = shouldColorize((globalThis as any).process?.stderr) ? COLORS : NO_COLORS;
    if (message != null) {
      const showsDifference = operator !== undefined && SHOW_DIFFERENCE.includes(operator);
      super(showsDifference ? describeDifference(actual, expected, operator, message, isFull) : String(message));
    } else {
      if (actual instanceof Error && expected instanceof Error && "stack" in actual && "stack" in expected) {
        actual = withoutStack(actual);
        expected = withoutStack(expected);
      }
      super(describe(actual, expected, operator, isFull));
    }

    this.generatedMessage = !message;
    // (the first line of the stack has the code too)
    Object.defineProperty(this, "name", {
      value: "AssertionError [ERR_ASSERTION]",
      enumerable: false,
      writable: true,
      configurable: true,
    });
    this.code = "ERR_ASSERTION";
    this.actual = details ? undefined : actual;
    this.expected = details ? undefined : expected;
    this.operator = details ? undefined : operator;
    details?.forEach((detail, i) => {
      Object.assign(this, {
        [`message ${i}`]: detail.message,
        [`actual ${i}`]: detail.actual,
        [`expected ${i}`]: detail.expected,
        [`operator ${i}`]: detail.operator,
        [`stack trace ${i}`]: detail.stack,
      });
    });
    Error.captureStackTrace?.(this, options.stackStartFn ?? options.stackStartFunction);
    void this.stack;
    this.name = "AssertionError";
    this.diff = diff;
  }

  toString(): string {
    return `${this.name} [${this.code}]: ${this.message}`;
  }

  [Symbol.for("nodejs.util.inspect.custom")](_depth: number, options: object): string {
    const { actual, expected } = this;
    if (typeof actual === "string") this.actual = shorten(actual);
    if (typeof expected === "string") this.expected = shorten(expected);
    // (not in full: the message shows both already)
    const text = inspect(this, { ...options, customInspect: false, depth: 0 });
    this.actual = actual;
    this.expected = expected;
    return text;
  }
}
withName("AssertionError", AssertionError);
