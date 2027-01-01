import { afterEach, describe, expect, it } from "vitest";
import readline from "../polyfills/readline";
import { PassThrough } from "../polyfills/stream";
import { promisify } from "../polyfills/util";

const { promises } = readline as any;
const later = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const HOME = "\x1b[H";
const BACKSPACE = "\x7f";
const CTRL_LEFT = "\x1b[1;5D";
const ctrl = (letter: string) => String.fromCharCode(letter.charCodeAt(0) - 96);

const open: any[] = [];
afterEach(() => {
  for (const rl of open.splice(0)) rl.close();
});

/** An interface in a terminal of `columns` wide. */
function terminal(options: Record<string, unknown> = {}, api: any = readline, columns = 20) {
  const input = new PassThrough();
  const output: any = Object.assign(new PassThrough(), { columns, isTTY: true });
  let text = "";
  output.on("data", (chunk: Uint8Array) => (text += chunk));
  const rl = api.createInterface({ input, output, ...options });
  open.push(rl);
  const lines: string[] = [];
  rl.on("line", (line: string) => lines.push(line));
  return {
    input,
    output,
    rl,
    lines,
    async type(...keys: string[]) {
      for (const key of keys) {
        input.write(key);
        await later(1);
      }
    },
    /** what was written since the last time */
    written() {
      const all = text;
      text = "";
      return all;
    },
  };
}

/** What comes out for input that isn't typed. */
async function linesOf(chunks: Array<string | Uint8Array>, options: Record<string, unknown> = {}) {
  const input = new PassThrough();
  const rl: any = readline.createInterface({ input, ...options } as any);
  const lines: string[] = [];
  rl.on("line", (line: string) => lines.push(line));
  for (const chunk of chunks) {
    input.write(chunk);
    await later(1);
  }
  input.end();
  await later();
  expect(rl.closed).toBe(true);
  return lines;
}

describe("lines of a stream", () => {
  it("knows each kind of line ending, and keeps the last line without one", async () => {
    expect(await linesOf(["a\nb\r\nc\rd\n\ne"])).toEqual(["a", "b", "c", "d", "", "e"]);
    expect(await linesOf(["a\n"])).toEqual(["a"]);
  });

  it("joins what comes in pieces", async () => {
    expect(await linesOf(["on", "e\ntw", "o", "\n"])).toEqual(["one", "two"]);
    expect(await linesOf(["a\r", "\nb"])).toEqual(["a", "b"]);
    expect(await linesOf([...new TextEncoder().encode("é日\n")].map((byte) => new Uint8Array([byte])))).toEqual(["é日"]);
  });

  it("keeps tabs and control characters", async () => {
    expect(await linesOf(["a\tb\x01\x7f\x1b[A\n"])).toEqual(["a\tb\x01\x7f\x1b[A"]);
  });

  it("can be used with for await", async () => {
    const input = new PassThrough();
    const rl = readline.createInterface({ input } as any);
    setTimeout(() => input.end("x\n".repeat(3000) + "last"), 1);
    const lines: string[] = [];
    for await (const line of rl as any) lines.push(line);
    expect([lines.length, lines.at(-1)]).toEqual([3001, "last"]);
  });
});

describe("editing a line in a terminal", () => {
  const typing = async (...keys: string[]) => {
    const t = terminal();
    await t.type(...keys);
    return [t.rl.line, t.rl.cursor];
  };

  it("moves and deletes, by character and by word", async () => {
    expect(await typing("helo", LEFT, "l", HOME, ">")).toEqual([">hello", 1]);
    expect(await typing("one two", BACKSPACE, CTRL_LEFT, "x")).toEqual(["one xtw", 5]);
    expect(await typing("one two", ctrl("w"))).toEqual(["one ", 4]);
    expect(await typing("a😀", LEFT, "b", "\x1b[3~")).toEqual(["ab", 2]);
  });

  // (Node 22 puts it at the end of the line)
  it("pastes in the middle", async () => {
    expect(await typing("one three", CTRL_LEFT, "two ")).toEqual(["one two three", 8]);
  });

  it("puts back what was cut, and undoes", async () => {
    expect(await typing("one two", CTRL_LEFT, ctrl("k"), ctrl("a"), ctrl("y"))).toEqual(["twoone ", 3]);
    expect(await typing("a", "b", "\x1f", "\x1f", "\x1e")).toEqual(["a", 1]);
  });

  it("searches the history for what was typed", async () => {
    const t = terminal();
    await t.type("two\r", "one\r", "three\r", "t", UP);
    expect(t.rl.line).toBe("three");
    await t.type(UP);
    expect(t.rl.line).toBe("two");
    await t.type(DOWN, DOWN);
    expect([t.rl.line, t.lines, t.rl.history]).toEqual(["t", ["two", "one", "three"], ["three", "one", "two"]]);
  });

  it("only writes what changed", async () => {
    const t = terminal({ prompt: "$ " });
    t.rl.prompt();
    await later(1);
    expect(t.written()).toBe("\x1b[1G\x1b[0J$ \x1b[3G");
    await t.type("a", "b");
    expect(t.written()).toBe("ab");
    await t.type(LEFT);
    expect(t.written()).toBe("\x1b[1D");
    await t.type("\r");
    expect(t.written()).toBe("\x1b[1C\r\n");
  });

  it("knows where the cursor is in text over several rows", () => {
    const { rl } = terminal({ prompt: "> " }, readline, 10);
    rl.line = "日本語テスト\n\tx";
    rl.cursor = rl.line.length;
    expect(rl.getCursorPos()).toEqual({ rows: 2, cols: 9 });
  });

  it("completes with tab", async () => {
    const completer = (line: string) => [[".help", ".error", ".exit"].filter((word) => word.startsWith(line)), line];
    const t = terminal({ completer }, readline, 40);
    await t.type(".h", "\t", "\r", ".e", "\t");
    expect(t.rl.line).toBe(".e");
    t.written();
    await t.type("\t");
    expect(t.written()).toContain("\r\n.error  .exit\r\n\r\n");
    expect(t.lines).toEqual([".help"]);

    const later = terminal({ completer: async (line: string) => completer(line) }, promises);
    await later.type(".h", "\t", "\r");
    expect(later.lines).toEqual([".help"]);
  });

  it("closes at ctrl+c and at ctrl+d, unless someone handles that", async () => {
    const t = terminal();
    let interrupts = 0;
    t.rl.on("SIGINT", () => interrupts++);
    await t.type("a", ctrl("c"), ctrl("d"));
    expect([interrupts, !!t.rl.closed]).toEqual([1, false]);
    await t.type(BACKSPACE, ctrl("d"));
    expect(t.rl.closed).toBe(true);
  });

  it("puts the terminal in raw mode, and back", () => {
    const input: any = new PassThrough();
    const modes: boolean[] = [];
    input.setRawMode = (mode: boolean) => modes.push(mode);
    readline.createInterface({ input, output: new PassThrough(), terminal: true } as any).close();
    expect(modes).toEqual([true, false]);
    expect([input.listenerCount("keypress"), input.listenerCount("end"), input.isPaused()]).toEqual([0, 0, true]);
  });

  it("uses the methods a program replaces", async () => {
    const t = terminal();
    const written: string[] = [];
    t.rl._writeToOutput = (text: string) => written.push(text.replace(/[a-z]/g, "*"));
    t.rl.question("? ", () => {});
    await t.type("p", "w");
    expect(written.join("")).toBe("? **");
  });
});

describe("question", () => {
  it("gives the answer to the callback, not as a line", async () => {
    const t = terminal({ prompt: "> " });
    const answers: string[] = [];
    t.rl.question("name? ", (answer: string) => answers.push(answer));
    expect(t.rl.getPrompt()).toBe("name? ");
    await t.type("bob\r", "x\r");
    expect([answers, t.lines, t.rl.getPrompt()]).toEqual([["bob"], ["x"], "> "]);
    t.rl.close();
    expect(() => t.rl.question("?", () => {})).toThrow(expect.objectContaining({ code: "ERR_USE_AFTER_CLOSE" }));
  });

  it("can be cancelled with a signal", async () => {
    const t = terminal();
    const controller = new AbortController();
    t.rl.question("name? ", { signal: controller.signal }, () => t.lines.push("answered"));
    controller.abort();
    await t.type("x\r");
    expect(t.lines).toEqual(["x"]);
    const ask = promisify(t.rl.question).bind(t.rl) as any;
    await expect(ask("?", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("gives a promise in readline/promises", async () => {
    const t = terminal({}, promises);
    const answer = t.rl.question("name? ");
    await t.type("bob\r");
    expect(await answer).toBe("bob");
    const interrupted = t.rl.question("name? ");
    interrupted.catch(() => {});
    await t.type(ctrl("c"));
    await expect(interrupted).rejects.toMatchObject({ name: "AbortError", message: "Aborted with Ctrl+C" });
    await expect(t.rl.question("?")).rejects.toMatchObject({ code: "ERR_USE_AFTER_CLOSE" });
  });
});

describe("the Interface", () => {
  it("can be made without new, and from separate arguments", () => {
    const input = new PassThrough();
    const made = [
      (readline.Interface as any)({ input }),
      readline.createInterface(input, new PassThrough(), undefined, true),
      readline.createInterface(input, Object.assign(new PassThrough(), { isTTY: true })),
    ] as any[];
    open.push(...made);
    expect(made.every((rl) => rl instanceof (readline.Interface as any))).toBe(true);
    expect(made.map((rl) => rl.terminal)).toEqual([false, true, true]);
  });

  it("refuses options it can't use, as Node does", () => {
    const create = (options: object) => () => readline.createInterface({ input: new PassThrough(), ...options } as any);
    expect(create({ completer: 5 })).toThrow("The argument 'completer' is invalid. Received 5");
    expect(create({ history: "x" })).toThrow('The "history" argument must be an instance of Array.');
    expect(create({ historySize: -1 })).toThrow('The value of "historySize" is out of range. It must be >= 0. Received -1');
    expect(create({ tabSize: 0 })).toThrow('The value of "tabSize" is out of range.');
  });
});

describe("keypress events", () => {
  const keysOf = async (...chunks: string[]) => {
    const input = new PassThrough();
    const keys: any[] = [];
    readline.emitKeypressEvents(input as any, { escapeCodeTimeout: 5 } as any);
    input.on("keypress", (_text: string, { name, ctrl, meta, shift }: any) => {
      keys.push([name, ctrl && "ctrl", meta && "meta", shift && "shift"].filter(Boolean).join(" "));
    });
    for (const chunk of chunks) {
      input.write(chunk);
      await later(1);
    }
    await later(20);
    return keys;
  };

  it("names the keys", async () => {
    expect(await keysOf("aB1", "\t\r\n \x7f", "\x03", "\x1ba")).toEqual(
      ["a", "b shift", "1", "tab", "return", "enter", "space", "backspace", "c ctrl", "a meta"]);
    expect(await keysOf("\x1b[A\x1bOB", "\x1b[1;5C", "\x1b[3;2~", "\x1b[24~", "\x1b[Z", "\x1b[200~")).toEqual(
      ["up", "down", "right ctrl", "delete shift", "f12", "tab shift", "paste-start"]);
  });

  it("waits a moment after the escape key for the rest of a sequence", async () => {
    expect(await keysOf("\x1b")).toEqual(["escape meta"]);
    expect(await keysOf("\x1b", "[", "A")).toEqual(["up"]);
  });
});

describe("the cursor functions", () => {
  it("write what a terminal understands", async () => {
    const output = new PassThrough();
    readline.cursorTo(output, 1, 2);
    readline.cursorTo(output, 3);
    readline.moveCursor(output, -2, 1);
    readline.clearLine(output, 0);
    readline.clearScreenDown(output);
    expect(String(output.read())).toBe("\x1b[3;2H\x1b[4G\x1b[2D\x1b[1B\x1b[2K\x1b[0J");
    expect(() => readline.cursorTo(output, NaN)).toThrow("The argument 'x' is invalid. Received NaN");
  });

  it("wait for commit() in readline/promises", async () => {
    const output = new PassThrough();
    const actions = new promises.Readline(output);
    actions.cursorTo(1).clearLine(1);
    expect(output.read()).toBe(null);
    await actions.commit();
    expect(String(output.read())).toBe("\x1b[2G\x1b[0K");
    await actions.clearScreenDown().rollback().commit();
    expect(output.read()).toBe(null);
  });
});
