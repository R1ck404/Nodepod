// The keys in what a terminal sends. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { StringDecoder } from "../polyfills/string_decoder.js";

export const ESCAPE = "\x1b";

/** What a 'keypress' event tells about the key. */
export interface Key {
  sequence?: string;
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  code?: string;
}

const isPair = (text: string, index: number): boolean => text.codePointAt(index)! >= 0x10000;

/** How many UTF-16 units the character left of `index` has. */
export function charLengthLeft(text: string, index: number): number {
  if (index <= 0) return 0;
  return (index > 1 && isPair(text, index - 2)) || isPair(text, index - 1) ? 2 : 1;
}

/** The same for the character at `index`; 1 after the end, for completions. */
export function charLengthAt(text: string, index: number): number {
  return text.length > index && isPair(text, index) ? 2 : 1;
}

export function commonPrefix(texts: string[]): string {
  if (texts.length === 0) return "";
  // (the first and the last in order differ the most)
  const sorted = [...texts].sort();
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  let length = 0;
  while (length < first.length && first[length] === last[length]) length++;
  return first.slice(0, length);
}

// by what follows the escape character: a name, with + for shift and ^ for ctrl
const KEY_NAMES: Record<string, string> = {
  // xterm, gnome: with a modifier, and without
  "[P": "f1", "[Q": "f2", "[R": "f3", "[S": "f4",
  OP: "f1", OQ: "f2", OR: "f3", OS: "f4",
  // xterm, rxvt
  "[11~": "f1", "[12~": "f2", "[13~": "f3", "[14~": "f4",
  "[200~": "paste-start", "[201~": "paste-end",
  // Cygwin
  "[[A": "f1", "[[B": "f2", "[[C": "f3", "[[D": "f4", "[[E": "f5",
  "[15~": "f5", "[17~": "f6", "[18~": "f7", "[19~": "f8", "[20~": "f9", "[21~": "f10", "[23~": "f11", "[24~": "f12",
  "[A": "up", "[B": "down", "[C": "right", "[D": "left", "[E": "clear", "[F": "end", "[H": "home",
  OA: "up", OB: "down", OC: "right", OD: "left", OE: "clear", OF: "end", OH: "home",
  "[1~": "home", "[2~": "insert", "[3~": "delete", "[4~": "end", "[5~": "pageup", "[6~": "pagedown",
  // putty
  "[[5~": "pageup", "[[6~": "pagedown",
  // rxvt
  "[7~": "home", "[8~": "end",
  "[a": "+up", "[b": "+down", "[c": "+right", "[d": "+left", "[e": "+clear",
  "[2$": "+insert", "[3$": "+delete", "[5$": "+pageup", "[6$": "+pagedown", "[7$": "+home", "[8$": "+end",
  Oa: "^up", Ob: "^down", Oc: "^right", Od: "^left", Oe: "^clear",
  "[2^": "^insert", "[3^": "^delete", "[5^": "^pageup", "[6^": "^pagedown", "[7^": "^home", "[8^": "^end",
  "[Z": "+tab",
};

const isDigit = (char: string): boolean => char >= "0" && char <= "9";

/**
 * Takes the input a character at a time and emits 'keypress' for each key. An
 * empty string says that nothing came after an escape character.
 */
function* emitKeys(stream: any): Generator<undefined, never, string> {
  for (;;) {
    let char = yield;
    let text = char;
    let escaped = false;
    const key: Key & { sequence: string } = { sequence: "", name: undefined, ctrl: false, meta: false, shift: false };

    if (char === ESCAPE) {
      escaped = true;
      text += char = yield;
      if (char === ESCAPE) text += char = yield;
    }

    if (escaped && (char === "O" || char === "[")) {
      let code = char;
      let modifier = 0;

      if (char === "O") {
        // ESC O letter, or ESC O modifier letter
        text += char = yield;
        if (isDigit(char)) {
          modifier = Number(char) - 1;
          text += char = yield;
        }
        code += char;
      } else {
        // ESC [ letter, ESC [ modifier letter, ESC [ [ letter, ESC [ [ number char
        text += char = yield;
        if (char === "[") {
          code += char;
          text += char = yield;
        }

        // Of what follows, just enough: `24;5~` is the key `[24~` with modifier
        // 5, `1;5H` is `[H` with modifier 5; the modifier can be left out. Three
        // digits without one tell that pasted text begins or ends.
        const start = text.length - 1;
        for (let digits = 0; digits < 3 && isDigit(char); digits++) text += char = yield;
        if (char === ";") {
          text += char = yield;
          if (isDigit(char)) text += yield;
        }

        const command = text.slice(start);
        let match = /^(?:(\d\d?)(?:;(\d))?([~^$])|(\d{3}~))$/.exec(command);
        if (match) {
          if (match[4]) {
            code += match[4];
          } else {
            code += match[1] + match[3];
            modifier = Number(match[2] || 1) - 1;
          }
        } else if ((match = /^((\d;)?(\d))?([A-Za-z])$/.exec(command))) {
          code += match[4];
          modifier = Number(match[3] || 1) - 1;
        } else {
          code += command;
        }
      }

      const name = KEY_NAMES[code] ?? "undefined";
      // the modifier is a sum: shift 1, left alt 2, ctrl 4, right alt 8
      key.ctrl = (modifier & 4) !== 0 || name[0] === "^";
      key.meta = (modifier & 10) !== 0;
      key.shift = (modifier & 1) !== 0 || name[0] === "+";
      key.code = code;
      key.name = name.replace(/^[+^]/, "");
    } else if (char === "\r") {
      key.name = "return";
      key.meta = escaped;
    } else if (char === "\n") {
      key.name = "enter";
      key.meta = escaped;
    } else if (char === "\t") {
      key.name = "tab";
      key.meta = escaped;
    } else if (char === "\b" || char === "\x7f") {
      key.name = "backspace";
      key.meta = escaped;
    } else if (char === ESCAPE) {
      key.name = "escape";
      key.meta = escaped;
    } else if (char === " ") {
      key.name = "space";
      key.meta = escaped;
    } else if (!escaped && char <= "\x1a") {
      // ctrl and a letter
      key.name = String.fromCharCode(char.charCodeAt(0) + 96);
      key.ctrl = true;
    } else if (/^[0-9A-Za-z]$/.test(char)) {
      key.name = char.toLowerCase();
      key.shift = /^[A-Z]$/.test(char);
      key.meta = escaped;
    } else if (escaped) {
      key.name = char.length > 0 ? undefined : "escape";
      key.meta = true;
    }

    key.sequence = text;

    if (text.length !== 0 && (key.name !== undefined || escaped)) {
      stream.emit("keypress", escaped ? undefined : text, key);
    } else if (charLengthAt(text, 0) === text.length) {
      // a character without a name, such as "."
      stream.emit("keypress", text, key);
    }
    // (nothing for a sequence that is broken)
  }
}

const KEYPRESS_DECODER = Symbol("keypress-decoder");
const ESCAPE_DECODER = Symbol("escape-decoder");

/** The part of a readline interface this keeps up to date. */
export interface KeyReader {
  escapeCodeTimeout?: number;
  isCompletionEnabled?: boolean;
  _sawKeyPress?: boolean;
}

/** Makes `stream` emit 'keypress' events, while someone listens to them. */
export function emitKeypressEvents(stream: any, reader: KeyReader = {}): void {
  if (stream[KEYPRESS_DECODER]) return;
  stream[KEYPRESS_DECODER] = new StringDecoder("utf8");

  const restart = () => {
    stream[ESCAPE_DECODER] = emitKeys(stream);
    stream[ESCAPE_DECODER].next();
  };
  restart();

  const { escapeCodeTimeout = 500 } = reader;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onData = (input: string | Uint8Array): void => {
    if (stream.listenerCount("keypress") === 0) {
      stream.removeListener("data", onData);
      stream.on("newListener", onNewListener);
      return;
    }
    const text: string = stream[KEYPRESS_DECODER].write(input);
    if (!text) return;
    clearTimeout(timer);
    reader._sawKeyPress = charLengthAt(text, 0) === text.length;
    // (not for a tab in text that is pasted)
    reader.isCompletionEnabled = false;
    let length = 0;
    for (const char of text) {
      length += char.length;
      const last = length === text.length;
      if (last) reader.isCompletionEnabled = true;
      try {
        stream[ESCAPE_DECODER].next(char);
      } catch (error) {
        // a listener threw, which ends the generator
        restart();
        throw error;
      }
      // the escape key, or the start of a sequence
      if (last && char === ESCAPE) timer = setTimeout(() => stream[ESCAPE_DECODER].next(""), escapeCodeTimeout);
    }
  };
  const onNewListener = (event: string): void => {
    if (event !== "keypress") return;
    stream.on("data", onData);
    stream.removeListener("newListener", onNewListener);
  };

  if (stream.listenerCount("keypress") > 0) stream.on("data", onData);
  else stream.on("newListener", onNewListener);
}
