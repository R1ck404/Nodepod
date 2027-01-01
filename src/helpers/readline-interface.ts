// The line editor of readline. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { EventEmitter } from "../polyfills/events.js";
import { getStringWidth, inspect, stripVTControlCharacters } from "../polyfills/inspect.js";
import { StringDecoder } from "../polyfills/string_decoder.js";
import { invalidArgType, invalidArgValue, nodeError, requireInteger, requireSignal, requireString } from "./argument-errors.js";
import { on } from "./event-waiting.js";
import { charLengthAt, charLengthLeft, commonPrefix, emitKeypressEvents, type Key } from "./readline-keys.js";
import { abortError, onAbort } from "./stream-checks.js";
import { clearScreenDown, cursorTo, moveCursor } from "./terminal-cursor.js";

export type Completions = [completions: string[], completeOn: string];

export interface InterfaceOptions {
  input: any;
  output?: any;
  completer?: (...args: any[]) => unknown;
  terminal?: boolean;
  history?: string[];
  historySize?: number;
  removeHistoryDuplicates?: boolean;
  prompt?: string;
  crlfDelay?: number;
  escapeCodeTimeout?: number;
  tabSize?: number;
  signal?: AbortSignal;
}

const HISTORY_SIZE = 30;
const MAX_UNDO = 2048;
const MAX_KILLED = 32;
const MIN_CRLF_DELAY = 100;
const ESCAPE_CODE_TIMEOUT = 500;
// \r\n, \n, or \r followed by something other than \n
const LINE_ENDING = /\r?\n|\r(?!\n)/;

const NO_KEY: Key = {};

const environment = (): Record<string, string | undefined> => (globalThis as any).process?.env ?? {};
export const isDumbTerminal = (): boolean => environment().TERM === "dumb";

interface Edit {
  text: string;
  cursor: number;
}

/**
 * What the interfaces of `readline` and `readline/promises` share. The methods
 * with an underscore are internal, but programs call and replace them.
 */
export class LineInterface extends EventEmitter {
  declare input: any;
  declare output: any;
  declare terminal: boolean;
  declare line: string;
  declare cursor: number;
  declare history: string[];
  declare historySize: number;
  declare historyIndex: number;
  declare removeHistoryDuplicates: boolean;
  declare completer: InterfaceOptions["completer"];
  declare crlfDelay: number;
  declare escapeCodeTimeout: number;
  declare tabSize: number;
  declare isCompletionEnabled: boolean;
  declare closed?: boolean;
  declare paused?: boolean;
  /** The row the cursor is in, from the first one of the prompt. */
  declare prevRows?: number;

  declare _prompt: string;
  declare _oldPrompt: string;
  declare _decoder: StringDecoder;
  declare _line_buffer?: string;
  declare _sawReturnAt: number;
  declare _sawKeyPress: boolean;
  declare _previousKey: Key | null;
  declare _questionCallback: ((answer: string) => void) | null;
  declare _questionReject?: (reason: unknown) => void;
  declare _lines?: AsyncIterableIterator<string>;
  /** What was typed before the history was searched with up and down. */
  declare _searched: string | null;
  declare _undoStack: Edit[];
  declare _redoStack: Edit[];
  // the last pieces of text that were cut, to put back with ctrl+y
  declare _killRing: string[];
  declare _killRingCursor: number;
  declare _yanking: boolean;

  constructor(
    input: InterfaceOptions | any,
    output?: any,
    completer?: InterfaceOptions["completer"],
    terminal?: boolean,
  ) {
    super();
    startInterface(this, input, output, completer, terminal);
  }

  get columns(): number {
    return this.output?.columns || Infinity;
  }

  setPrompt(prompt: string): void {
    this._prompt = prompt;
  }

  getPrompt(): string {
    return this._prompt;
  }

  _setRawMode(mode: boolean): boolean | undefined {
    const before = this.input.isRaw;
    if (typeof this.input.setRawMode === "function") this.input.setRawMode(mode);
    return before;
  }

  prompt(preserveCursor?: boolean): void {
    if (this.paused) this.resume();
    if (this.terminal && !isDumbTerminal()) {
      if (!preserveCursor) this.cursor = 0;
      this._refreshLine();
    } else {
      this._writeToOutput(this._prompt);
    }
  }

  _ask(query: string, callback: (answer: string) => void): void {
    if (this.closed) throw nodeError(Error, "ERR_USE_AFTER_CLOSE", "readline was closed");
    if (!this._questionCallback) {
      this._oldPrompt = this._prompt;
      this.setPrompt(query);
      this._questionCallback = callback;
    }
    this.prompt();
  }

  _cancelQuestion(): void {
    if (!this._questionCallback) return;
    this._questionCallback = null;
    this.setPrompt(this._oldPrompt);
    this.clearLine();
  }

  _onLine(line: string): void {
    const answer = this._questionCallback;
    if (answer) {
      this._questionCallback = null;
      this.setPrompt(this._oldPrompt);
      answer(line);
    } else {
      this.emit("line", line);
    }
  }

  _writeToOutput(text: string): void {
    requireString(text, "stringToWrite");
    this.output?.write(text);
  }

  _addHistory(): string {
    const { line, history } = this;
    if (this.historySize === 0 || line.trim().length === 0) return line;

    if (history[0] !== line) {
      if (this.removeHistoryDuplicates) {
        const earlier = history.indexOf(line);
        if (earlier !== -1) history.splice(earlier, 1);
      }
      history.unshift(line);
      if (history.length > this.historySize) history.pop();
    }
    this.historyIndex = -1;

    // (a listener can remove the line from the history, such as a password)
    const added = this.history[0];
    this.emit("history", this.history);
    return added;
  }

  /** Writes the prompt and the line again. */
  _refreshLine(): void {
    const line = this._prompt + this.line;
    const end = this._getDisplayPos(line);
    const cursor = this.getCursorPos();

    // to the start of the prompt
    if (this.prevRows) moveCursor(this.output, 0, -this.prevRows);
    cursorTo(this.output, 0);
    clearScreenDown(this.output);

    this._writeToOutput(line);
    // the terminal only goes to the next row when there is something in it
    if (end.cols === 0) this._writeToOutput(" ");

    cursorTo(this.output, cursor.cols);
    if (end.rows > cursor.rows) moveCursor(this.output, 0, cursor.rows - end.rows);
    this.prevRows = cursor.rows;
  }

  close(): void {
    if (this.closed) return;
    this.pause();
    if (this.terminal) this._setRawMode(false);
    this.closed = true;
    this.emit("close");
  }

  pause(): this | undefined {
    if (this.paused) return;
    this.input.pause();
    this.paused = true;
    this.emit("pause");
    return this;
  }

  resume(): this | undefined {
    if (!this.paused) return;
    this.input.resume();
    this.paused = false;
    this.emit("resume");
    return this;
  }

  /** As if `text`, or the key, was typed. */
  write(text?: string | Uint8Array | null, key?: Key): void {
    if (this.paused) this.resume();
    if (this.terminal) this._ttyWrite(text, key);
    else this._normalWrite(text as string | Uint8Array);
  }

  /** The input, when it doesn't come from a terminal. */
  _normalWrite(input?: string | Uint8Array): void {
    if (input === undefined) return;
    let text = this._decoder.write(input);
    if (this._sawReturnAt && Date.now() - this._sawReturnAt <= this.crlfDelay) {
      if (text.startsWith("\n")) text = text.slice(1);
      this._sawReturnAt = 0;
    }
    // (only the new part is searched: a line can come in many pieces)
    const hasEnding = LINE_ENDING.test(text);
    text = (this._line_buffer ?? "") + text;
    if (!hasEnding) {
      this._line_buffer = text;
      return;
    }
    this._sawReturnAt = text.endsWith("\r") ? Date.now() : 0;
    const lines = text.split(LINE_ENDING);
    this._line_buffer = lines.pop();
    for (const line of lines) this._onLine(line);
  }

  _insertString(text: string): void {
    this._beforeEdit();
    const { line, cursor } = this;
    const atEnd = cursor >= line.length;
    // (not for pasted text: looking for the cursor at each character is slow)
    const before = atEnd && this.isCompletionEnabled ? this.getCursorPos() : undefined;
    this.line = line.slice(0, cursor) + text + line.slice(cursor);
    this.cursor = cursor + text.length;
    if (!atEnd || (before && before.rows < this.getCursorPos().rows)) this._refreshLine();
    else this._writeToOutput(text);
  }

  async _tabComplete(lastKeypressWasTab: boolean): Promise<void> {
    this.pause();
    let completions: Completions;
    try {
      completions = (await this.completer!(this.line.slice(0, this.cursor))) as Completions;
    } catch (error) {
      this._writeToOutput(`Tab completion error: ${inspect(error)}`);
      return;
    } finally {
      this.resume();
    }
    this._useCompletions(lastKeypressWasTab, completions);
  }

  _useCompletions(lastKeypressWasTab: boolean, [completions, completeOn]: Completions): void {
    if (!completions || completions.length === 0) return;

    // what they all start with
    const prefix = commonPrefix(completions.filter((completion) => completion !== ""));
    if (prefix.startsWith(completeOn) && prefix.length > completeOn.length) {
      this._insertString(prefix.slice(completeOn.length));
      return;
    }
    if (!completeOn.startsWith(prefix)) {
      const start = this.cursor - completeOn.length;
      this.line = this.line.slice(0, start) + prefix + this.line.slice(this.cursor);
      this.cursor = start + prefix.length;
      this._refreshLine();
      return;
    }

    // at the second tab: all of them, in columns
    if (!lastKeypressWasTab) return;
    this._beforeEdit();
    const widths = completions.map((completion) => getStringWidth(completion));
    const width = widths.reduce((a, b) => Math.max(a, b)) + 2;
    const fitting = Math.floor(this.columns / width) || 1;
    const perRow = fitting === Infinity ? 1 : fitting;
    let text = "\r\n";
    let inRow = 0;
    let padding = 0;
    completions.forEach((completion, i) => {
      if (completion === "" || inRow === perRow) {
        text += "\r\n";
        inRow = 0;
        padding = 0;
      } else {
        text += " ".repeat(padding);
      }
      if (completion === "") {
        text += "\r\n";
      } else {
        text += completion;
        padding = width - widths[i];
        inRow++;
      }
    });
    if (inRow !== 0) text += "\r\n\r\n";
    this._writeToOutput(text);
    this._refreshLine();
  }

  /** How long the word left of the cursor is, with the spaces after it. */
  _wordLeftLength(): number {
    // (looking back from the end would take quadratic time)
    const reversed = Array.from(this.line.slice(0, this.cursor)).reverse().join("");
    return /^\s*(?:[^\w\s]+|\w+)?/.exec(reversed)![0].length;
  }

  _wordLeft(): void {
    if (this.cursor > 0) this._moveCursor(-this._wordLeftLength());
  }

  _wordRight(): void {
    if (this.cursor >= this.line.length) return;
    this._moveCursor(/^(?:\s+|[^\w\s]+|\w+)\s*/.exec(this.line.slice(this.cursor))![0].length);
  }

  /** Removes `left` units before the cursor, and `right` after it. */
  _delete(left: number, right: number): void {
    this._beforeEdit();
    this.line = this.line.slice(0, this.cursor - left) + this.line.slice(this.cursor + right);
    this.cursor -= left;
    this._refreshLine();
  }

  _deleteLeft(): void {
    if (this.cursor > 0 && this.line.length > 0) this._delete(charLengthLeft(this.line, this.cursor), 0);
  }

  _deleteRight(): void {
    if (this.cursor < this.line.length) this._delete(0, charLengthAt(this.line, this.cursor));
  }

  _deleteWordLeft(): void {
    if (this.cursor > 0) this._delete(this._wordLeftLength(), 0);
  }

  _deleteWordRight(): void {
    if (this.cursor >= this.line.length) return;
    this._delete(0, /^(?:\s+|\W+|\w+)\s*/.exec(this.line.slice(this.cursor))![0].length);
  }

  _deleteLineLeft(): void {
    this._pushToKillRing(this.line.slice(0, this.cursor));
    this._delete(this.cursor, 0);
  }

  _deleteLineRight(): void {
    this._pushToKillRing(this.line.slice(this.cursor));
    this._delete(0, this.line.length - this.cursor);
  }

  _pushToKillRing(text: string): void {
    if (!text || text === this._killRing[0]) return;
    this._killRing.unshift(text);
    this._killRingCursor = 0;
    if (this._killRing.length > MAX_KILLED) this._killRing.pop();
  }

  /** Puts back what was cut last. */
  _yank(): void {
    if (this._killRing.length === 0) return;
    this._yanking = true;
    this._insertString(this._killRing[this._killRingCursor]);
  }

  /** Replaces what was just put back by what was cut before it. */
  _yankPop(): void {
    if (!this._yanking || this._killRing.length < 2) return;
    const last = this._killRing[this._killRingCursor];
    this._killRingCursor = (this._killRingCursor + 1) % this._killRing.length;
    const text = this._killRing[this._killRingCursor];
    const start = this.line.slice(0, this.cursor - last.length);
    this.line = start + text + this.line.slice(this.cursor);
    this.cursor = start.length + text.length;
    this._refreshLine();
  }

  clearLine(): void {
    this._moveCursor(Infinity);
    this._writeToOutput("\r\n");
    this.line = "";
    this.cursor = 0;
    this.prevRows = 0;
  }

  /** The line is complete. */
  _line(): void {
    const line = this._addHistory();
    this._undoStack = [];
    this._redoStack = [];
    this.clearLine();
    this._onLine(line);
  }

  /** Remembers the line for ctrl+_ (undo). */
  _beforeEdit(): void {
    if (this._undoStack.push({ text: this.line, cursor: this.cursor }) > MAX_UNDO) this._undoStack.shift();
  }

  _restore(from: Edit[], to: Edit[]): void {
    const edit = from.pop();
    if (!edit) return;
    to.push({ text: this.line, cursor: this.cursor });
    this.line = edit.text;
    this.cursor = edit.cursor;
    this._refreshLine();
  }

  _undo(): void {
    this._restore(this._undoStack, this._redoStack);
  }

  _redo(): void {
    this._restore(this._redoStack, this._undoStack);
  }

  /** To the next line of the history, in that direction, that starts with what was typed. */
  _searchHistory(step: 1 | -1): void {
    const { history } = this;
    this._beforeEdit();
    const typed = this._searched || "";
    let index = this.historyIndex + step;
    while (index >= 0 && index < history.length && (!history[index].startsWith(typed) || this.line === history[index])) {
      index += step;
    }
    this.line = history[index] ?? typed;
    this.historyIndex = index;
    this.cursor = this.line.length;
    this._refreshLine();
  }

  _historyNext(): void {
    if (this.historyIndex >= 0) this._searchHistory(-1);
  }

  _historyPrev(): void {
    if (this.historyIndex < this.history.length && this.history.length) this._searchHistory(1);
  }

  /** Where the cursor is after `text`. */
  _getDisplayPos(text: string): { cols: number; rows: number } {
    const { columns, tabSize } = this;
    let offset = 0;
    let rows = 0;
    for (const char of stripVTControlCharacters(text)) {
      if (char === "\n") {
        // one row, also when it is empty or has no end
        rows += Math.ceil(offset / columns) || 1;
        offset = 0;
      } else if (char === "\t") {
        offset += tabSize - (offset % tabSize);
      } else {
        const width = getStringWidth(char, false);
        // a wide character doesn't go in the last column
        if (width === 2 && (offset + 1) % columns === 0) offset++;
        offset += width;
      }
    }
    const cols = offset % columns;
    return { cols, rows: rows + (offset - cols) / columns };
  }

  getCursorPos(): { cols: number; rows: number } {
    return this._getDisplayPos(this._prompt + this.line.slice(0, this.cursor));
  }

  _getCursorPos(): { cols: number; rows: number } {
    return this.getCursorPos();
  }

  _moveCursor(distance: number): void {
    if (distance === 0) return;
    const before = this.getCursorPos();
    this.cursor = Math.min(Math.max(this.cursor + distance, 0), this.line.length);
    const after = this.getCursorPos();
    if (before.rows === after.rows) moveCursor(this.output, after.cols - before.cols, 0);
    else this._refreshLine();
  }

  /** A key that was pressed in the terminal. */
  _ttyWrite(text?: string | Uint8Array | null, key: Key = NO_KEY): void {
    key ??= NO_KEY;
    const previous = this._previousKey;
    this._previousKey = key;
    const { name } = key;

    if (!key.meta || name !== "y") this._yanking = false;

    if ((name === "up" || name === "down") && !key.ctrl && !key.meta && !key.shift) {
      this._searched ??= this.line.slice(0, this.cursor);
    } else if (this._searched !== null) {
      this._searched = null;
      // (nothing was found)
      if (this.history.length === this.historyIndex) this.historyIndex = -1;
    }

    const first = key.sequence?.charCodeAt(0);
    if (first === 0x1f) this._undo();
    else if (first === 0x1e) this._redo();
    else if (name === "escape") return;
    else if (key.ctrl && key.shift) {
      if (name === "backspace") this._deleteLineLeft();
      else if (name === "delete") this._deleteLineRight();
    } else if (key.ctrl) this._ctrlKey(name);
    else if (key.meta) this._metaKey(name);
    else this._plainKey(text, key, previous);
  }

  _ctrlKey(name: string | undefined): void {
    switch (name) {
      case "c":
        if (this.listenerCount("SIGINT") > 0) {
          this.emit("SIGINT");
        } else {
          this.close();
          this._questionReject?.(Object.assign(abortError(), { message: "Aborted with Ctrl+C" }));
        }
        break;
      case "d": // delete, or the end of the input when there is nothing
        if (this.cursor === 0 && this.line.length === 0) {
          this.close();
          this._questionReject?.(Object.assign(abortError(), { message: "Aborted with Ctrl+D" }));
        } else {
          this._deleteRight();
        }
        break;
      case "h": return this._deleteLeft();
      case "u": return this._deleteLineLeft();
      case "k": return this._deleteLineRight();
      case "a": return this._moveCursor(-Infinity);
      case "e": return this._moveCursor(Infinity);
      case "b": return this._moveCursor(-charLengthLeft(this.line, this.cursor));
      case "f": return this._moveCursor(charLengthAt(this.line, this.cursor));
      case "l":
        cursorTo(this.output, 0, 0);
        clearScreenDown(this.output);
        this._refreshLine();
        break;
      case "n": return this._historyNext();
      case "p": return this._historyPrev();
      case "y": return this._yank();
      case "z": // (there is nothing that could stop a process and continue it)
        if (this.listenerCount("SIGTSTP") > 0) this.emit("SIGTSTP");
        break;
      case "w":
      case "backspace": return this._deleteWordLeft();
      case "delete": return this._deleteWordRight();
      case "left": return this._wordLeft();
      case "right": return this._wordRight();
    }
  }

  _metaKey(name: string | undefined): void {
    switch (name) {
      case "b": return this._wordLeft();
      case "f": return this._wordRight();
      case "d":
      case "delete": return this._deleteWordRight();
      case "backspace": return this._deleteWordLeft();
      case "y": return this._yankPop();
    }
  }

  _plainKey(text: string | Uint8Array | null | undefined, { name }: Key, previous: Key | null): void {
    // \r only matters to a \n right after it
    if (name !== "enter" && name !== "return") this._sawReturnAt = 0;

    switch (name) {
      case "return":
      case "enter": return this._endLine(name);
      case "backspace": return this._deleteLeft();
      case "delete": return this._deleteRight();
      case "left": return this._moveCursor(-charLengthLeft(this.line, this.cursor));
      case "right": return this._moveCursor(charLengthAt(this.line, this.cursor));
      case "home": return this._moveCursor(-Infinity);
      case "end": return this._moveCursor(Infinity);
      case "up": return this._historyPrev();
      case "down": return this._historyNext();
      case "tab":
        if (typeof this.completer === "function" && this.isCompletionEnabled) {
          void this._tabComplete(previous?.name === "tab");
          return;
        }
    }
    if (typeof text !== "string" || !text) return;
    const lines = text.split(LINE_ENDING);
    const rest = lines.pop()!;
    for (const line of lines) {
      this._insertString(line);
      this._line();
    }
    this._insertString(rest);
  }

  /** \r, or a \n that doesn't belong to the \r before it. */
  _endLine(name: "return" | "enter"): void {
    const now = Date.now();
    const sawReturnAt = this._sawReturnAt;
    this._sawReturnAt = name === "return" ? now : 0;
    if (name === "return" || sawReturnAt === 0 || now - sawReturnAt > this.crlfDelay) this._line();
  }

  /** The lines from now on. Who leaves the loop before the end closes the interface. */
  [Symbol.asyncIterator](): AsyncIterableIterator<string> {
    return (this._lines ??= linesOf(this));
  }
}

const dispose = (Symbol as { dispose?: symbol }).dispose;
if (dispose) {
  Object.defineProperty(LineInterface.prototype, dispose, {
    value(this: LineInterface) {
      this.close();
    },
    writable: true,
    configurable: true,
  });
}

function linesOf(lineInterface: LineInterface): AsyncIterableIterator<string> {
  const events = on(lineInterface, "line", { close: ["close"], highWaterMark: 1024 });
  return {
    async next() {
      const { value, done } = await events.next();
      return done ? { value: undefined, done } : { value: value[0] as string, done: false };
    },
    async return() {
      lineInterface.close();
      await events.return!();
      return { value: undefined, done: true };
    },
    async throw(error: unknown) {
      return events.throw!(error) as never;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

/** What the constructors do. (`Interface` of `readline` can be called without `new`.) */
export function startInterface(
  self: LineInterface,
  input: InterfaceOptions | any,
  output?: any,
  completer?: InterfaceOptions["completer"],
  terminal?: boolean,
): void {
  const options: Partial<InterfaceOptions> = input?.input ? input : {};
  if (input?.input) ({ input, output, completer, terminal } = input);
  const { history = [], historySize = HISTORY_SIZE, tabSize = 8, escapeCodeTimeout = ESCAPE_CODE_TIMEOUT, signal } = options;

  requireInteger(tabSize, "tabSize", 1, 0xffffffff);
  if (!Number.isFinite(escapeCodeTimeout)) {
    throw invalidArgValue("input.escapeCodeTimeout", ESCAPE_CODE_TIMEOUT);
  }
  if (signal) requireSignal(signal, "options.signal");
  if (completer !== undefined && typeof completer !== "function") throw invalidArgValue("completer", completer);
  if (!Array.isArray(history)) throw invalidArgType("history", "an instance of Array", history);
  if (typeof historySize !== "number") throw invalidArgType("historySize", "of type number", historySize);
  if (!(historySize >= 0)) {
    throw nodeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "historySize" is out of range. It must be >= 0. Received ${inspect(historySize)}`);
  }

  self.input = input;
  self.output = output;
  self.completer = completer;
  self.terminal = !!(terminal ?? output?.isTTY);
  self.line = "";
  self.history = history;
  self.historySize = historySize;
  self.removeHistoryDuplicates = !!options.removeHistoryDuplicates;
  self.crlfDelay = Math.max(MIN_CRLF_DELAY, options.crlfDelay || 0);
  self.escapeCodeTimeout = escapeCodeTimeout;
  self.tabSize = tabSize;
  self.isCompletionEnabled = true;
  self._sawReturnAt = 0;
  self._sawKeyPress = false;
  self._previousKey = null;
  self._questionCallback = null;
  self._searched = null;
  self._undoStack = [];
  self._redoStack = [];
  self._killRing = [];
  self._killRingCursor = 0;
  self._yanking = false;
  self.setPrompt(options.prompt ?? "> ");

  const listeners: Array<[target: any, event: string, listener: (...args: any[]) => void]> = [
    [input, "error", (error: unknown) => self.emit("error", error)],
  ];
  // the last line doesn't need an end
  const endWith = (rest: string | undefined) => {
    if (rest) self.emit("line", rest);
    self.close();
  };

  if (self.terminal) {
    self.cursor = 0;
    self.historyIndex = -1;
    emitKeypressEvents(input, self);
    listeners.push([input, "keypress", (text: string, key?: Key) => {
      self._ttyWrite(text, key);
      // (a character in two halves is only shown right when it is complete)
      const first = key?.sequence?.codePointAt(0) ?? 0;
      if (first >= 0xd800 && first <= 0xdfff) self._refreshLine();
    }]);
    listeners.push([input, "end", () => endWith(self.line)]);
    if (output != null) listeners.push([output, "resize", () => self._refreshLine()]);
    self._setRawMode(true);
  } else {
    self._decoder = new StringDecoder("utf8");
    listeners.push([input, "data", (chunk: string | Uint8Array) => self._normalWrite(chunk)]);
    listeners.push([input, "end", () => endWith(self._line_buffer)]);
  }

  for (const [target, event, listener] of listeners) target.on(event, listener);
  self.once("close", () => {
    for (const [target, event, listener] of listeners) target.removeListener(event, listener);
  });

  if (signal?.aborted) queueMicrotask(() => self.close());
  else if (signal) self.once("close", onAbort(signal, () => self.close()));

  input.resume();
}
