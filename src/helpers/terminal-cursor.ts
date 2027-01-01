// The cursor functions of readline and tty. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { invalidArgType, invalidArgValue, nodeError, requireFunction, requireInteger } from "./argument-errors.js";
import { canWrite } from "./stream-checks.js";

type Done = (error?: Error | null) => void;

const CLEAR_LINE = "\x1b[2K";
const CLEAR_TO_START = "\x1b[1K";
const CLEAR_TO_END = "\x1b[0K";
const CLEAR_DOWN = "\x1b[0J";

const clearing = (direction: number): string =>
  direction < 0 ? CLEAR_TO_START : direction > 0 ? CLEAR_TO_END : CLEAR_LINE;

const position = (x: number, y?: number | null): string =>
  typeof y === "number" ? `\x1b[${y + 1};${x + 1}H` : `\x1b[${x + 1}G`;

function movement(dx: number, dy: number): string {
  let data = "";
  if (dx) data += dx < 0 ? `\x1b[${-dx}D` : `\x1b[${dx}C`;
  if (dy) data += dy < 0 ? `\x1b[${-dy}A` : `\x1b[${dy}B`;
  return data;
}

/** Writes `data`, or nothing when there is no stream or nothing to do. */
function send(stream: any, data: string, callback: Done | undefined): boolean {
  if (stream != null && data) return stream.write(data, callback);
  if (callback) queueMicrotask(() => callback(null));
  return true;
}

function requireCallback(callback: unknown): void {
  if (callback !== undefined) requireFunction(callback, "callback");
}

export function cursorTo(stream: any, x: number, y?: number | Done | null, callback?: Done): boolean {
  requireCallback(callback);
  if (typeof y === "function") {
    callback = y;
    y = undefined;
  }
  if (Number.isNaN(x)) throw invalidArgValue("x", x);
  if (Number.isNaN(y)) throw invalidArgValue("y", y);
  if (stream == null || (typeof x !== "number" && typeof y !== "number")) return send(null, "", callback);
  if (typeof x !== "number") {
    throw nodeError(TypeError, "ERR_INVALID_CURSOR_POS", "Cannot set cursor row without setting its column");
  }
  return send(stream, position(x, y), callback);
}

export function moveCursor(stream: any, dx: number, dy: number, callback?: Done): boolean {
  requireCallback(callback);
  return send(stream, movement(dx, dy), callback);
}

/** What is left of the cursor (-1), right of it (1), or the whole line (0). */
export function clearLine(stream: any, direction: number, callback?: Done): boolean {
  requireCallback(callback);
  return send(stream, clearing(direction), callback);
}

/** From the cursor down. */
export function clearScreenDown(stream: any, callback?: Done): boolean {
  requireCallback(callback);
  return send(stream, CLEAR_DOWN, callback);
}

/** The same functions for `readline/promises`: they wait for commit(). */
export class Readline {
  #stream: any;
  #autoCommit = false;
  #todo: string[] = [];

  constructor(stream: any, options?: { autoCommit?: boolean }) {
    if (!canWrite(stream)) throw invalidArgType("stream", "an instance of Writable", stream);
    this.#stream = stream;
    if (options?.autoCommit != null) {
      if (typeof options.autoCommit !== "boolean") throw invalidArgType("options.autoCommit", "of type boolean", options.autoCommit);
      this.#autoCommit = options.autoCommit;
    }
  }

  #add(data: string): this {
    if (this.#autoCommit) queueMicrotask(() => this.#stream.write(data));
    else this.#todo.push(data);
    return this;
  }

  cursorTo(x: number, y?: number | null): this {
    requireInteger(x, "x");
    if (y != null) requireInteger(y, "y");
    return this.#add(position(x, y));
  }

  moveCursor(dx: number, dy: number): this {
    if (!dx && !dy) return this;
    requireInteger(dx, "dx");
    requireInteger(dy, "dy");
    return this.#add(movement(dx, dy));
  }

  clearLine(direction: -1 | 0 | 1): this {
    requireInteger(direction, "dir", -1, 1);
    return this.#add(clearing(direction));
  }

  clearScreenDown(): this {
    return this.#add(CLEAR_DOWN);
  }

  commit(): Promise<unknown> {
    return new Promise((resolve) => {
      this.#stream.write(this.#todo.join(""), resolve);
      this.#todo = [];
    });
  }

  rollback(): this {
    this.#todo = [];
    return this;
  }
}
