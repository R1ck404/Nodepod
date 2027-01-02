// readline: reads a stream a line at a time, and edits the line in a terminal.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { withName } from "../helpers/class-names.js";
import {
  isDumbTerminal,
  LineInterface,
  startInterface,
  type Completions,
  type InterfaceOptions,
} from "../helpers/readline-interface.js";
import { emitKeypressEvents, type Key } from "../helpers/readline-keys.js";
import { abortError, onAbort } from "../helpers/stream-checks.js";
import { clearLine, clearScreenDown, cursorTo, moveCursor, Readline } from "../helpers/terminal-cursor.js";
import { requireSignal } from "../helpers/argument-errors.js";
import { EventEmitter } from "./events.js";
import { inspect } from "./inspect.js";

type Answer = (answer: string) => void;
interface QuestionOptions {
  signal?: AbortSignal;
}
type InterfaceArguments = [
  input: InterfaceOptions | any,
  output?: any,
  completer?: InterfaceOptions["completer"],
  terminal?: boolean,
];

// readline

export interface Interface extends LineInterface {
  question(query: string, callback: Answer): void;
  question(query: string, options: QuestionOptions, callback: Answer): void;
}

interface InterfaceConstructor {
  new (...args: InterfaceArguments): Interface;
  (...args: InterfaceArguments): Interface;
  prototype: any;
}

export const Interface = function Interface(
  this: any,
  input: InterfaceOptions | any,
  output: any,
  completer: InterfaceOptions["completer"],
  terminal: boolean | undefined,
) {
  if (!(this instanceof (Interface as any))) return new (Interface as any)(input, output, completer, terminal);
  EventEmitter.call(this);
  // a completer can answer with a callback, or directly
  if (input?.input && input.completer) input.completer = withCallback(input.completer);
  startInterface(this, input, output, withCallback(completer), terminal);
  if (isDumbTerminal()) this._ttyWrite = writeToDumbTerminal;
} as unknown as InterfaceConstructor;

Object.setPrototypeOf(Interface.prototype, LineInterface.prototype);
Object.setPrototypeOf(Interface, LineInterface);

type Completer = NonNullable<InterfaceOptions["completer"]>;

function withCallback(completer: Completer | undefined): Completer | undefined {
  if (typeof completer !== "function" || completer.length === 2) return completer;
  return (line: string, callback: (error: unknown, completions: unknown) => void) => callback(null, completer(line));
}

Interface.prototype.question = function question(
  query: string,
  options?: QuestionOptions | Answer | null,
  callback?: Answer,
): void {
  const answer = typeof options === "function" ? options : callback;
  const signal = (typeof options === "object" && options?.signal) || undefined;
  let stop: (() => void) | undefined;
  if (signal) {
    requireSignal(signal, "options.signal");
    if (signal.aborted) return;
    stop = onAbort(signal, () => this._cancelQuestion());
  }
  if (typeof answer !== "function") return;
  this._ask(query, (text: string) => {
    stop?.();
    answer(text);
  });
};

// (util.promisify(rl.question) gives this one)
Interface.prototype.question[Symbol.for("nodejs.util.promisify.custom")] = function question(
  this: Interface,
  query: string,
  options?: QuestionOptions | null,
): Promise<string> {
  const given = typeof options === "object" && options ? options : {};
  const { signal } = given;
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  return new Promise((resolve, reject) => {
    const stop = signal && onAbort(signal, () => reject(abortError(signal.reason)));
    this.question(query, given, (answer) => {
      stop?.();
      resolve(answer);
    });
  });
};

Interface.prototype._tabComplete = function _tabComplete(lastKeypressWasTab: boolean): void {
  this.pause();
  this.completer(this.line.slice(0, this.cursor), (error: unknown, completions: Completions) => {
    this.resume();
    if (error) this._writeToOutput(`Tab completion error: ${inspect(error)}`);
    else this._useCompletions(lastKeypressWasTab, completions);
  });
};

/** In a terminal without cursor keys and the like, there is only Enter. */
function writeToDumbTerminal(this: LineInterface, text?: string | Uint8Array | null, key?: Key): void {
  const name = key?.name;
  if (name === "escape") return;
  if (name !== "enter" && name !== "return") this._sawReturnAt = 0;
  if (key?.ctrl && name === "c") {
    if (this.listenerCount("SIGINT") > 0) this.emit("SIGINT");
    else this.close();
  } else if (key?.ctrl && name === "d") {
    this.close();
  } else if (name === "return" || name === "enter") {
    this._endLine(name);
  } else if (typeof text === "string" && text) {
    this.line += text;
    this.cursor += text.length;
    this._writeToOutput(text);
  }
}

// (Not arrow functions: some packages write `new readline.createInterface()`.)
export const createInterface = withName("createInterface", function (
  input: InterfaceOptions | any,
  output?: any,
  completer?: InterfaceOptions["completer"],
  terminal?: boolean,
): Interface {
  return new Interface(input, output, completer, terminal);
});

// readline/promises

class PromisesInterface extends LineInterface {
  question(query: string, options?: QuestionOptions | null): Promise<string> {
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      let stop: (() => void) | undefined;
      if (signal) {
        requireSignal(signal, "options.signal");
        if (signal.aborted) {
          reject(abortError(signal.reason));
          return;
        }
        stop = onAbort(signal, () => {
          this._cancelQuestion();
          reject(abortError(signal.reason));
        });
      }
      this._questionReject = reject;
      this._ask(query, (answer) => {
        stop?.();
        resolve(answer);
      });
    });
  }
}

export const promises = {
  Interface: withName("Interface", PromisesInterface),
  Readline: withName("Readline", Readline),
  createInterface: function (...args: InterfaceArguments): PromisesInterface {
    return new PromisesInterface(...args);
  },
};

export { clearLine, clearScreenDown, cursorTo, emitKeypressEvents, moveCursor };

export default {
  Interface,
  clearLine,
  clearScreenDown,
  createInterface,
  cursorTo,
  emitKeypressEvents,
  moveCursor,
  promises,
};
