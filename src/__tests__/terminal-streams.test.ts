import * as nativeTimers from "node:timers";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import {
  clearStreamingCallbacks,
  endStdin,
  executeNodeBinary,
  initShellExec,
  sendStdin,
  setStreamingCallbacks,
  takeStdinBacklog,
} from "../polyfills/child_process";
import { shownText, textToBytes } from "../helpers/byte-text";
import net from "../polyfills/net";
import { buildProcessEnv } from "../polyfills/process";
import { Readable, Writable } from "../polyfills/stream";
import tty from "../polyfills/tty";
import { styleText } from "../polyfills/util";

const wait = (ms = 0) => new Promise((resolve) => nativeTimers.setTimeout(resolve, ms));

function streams() {
  let text = "";
  const process = buildProcessEnv({ onStdout: (part) => (text += part), onStderr: () => {} });
  return { ...process, written: () => text };
}

describe("process.stdout", () => {
  it("is a stream as in Node", () => {
    const { stdout, stderr, stdin } = streams();
    for (const stream of [stdout, stderr]) {
      expect(stream).toBeInstanceOf(tty.WriteStream);
      expect(stream).toBeInstanceOf(net.Socket);
      expect(stream).toBeInstanceOf(Writable);
      expect([stream.readable, stream.writable]).toEqual([false, true]);
    }
    expect(stdin).toBeInstanceOf(tty.ReadStream);
    expect(stdin).toBeInstanceOf(Readable);
    expect([stdin.fd, stdout.fd, stderr.fd]).toEqual([0, 1, 2]);
  });

  it("writes at once, text and bytes in any encoding", () => {
    const { stdout, written } = streams();
    stdout.write("é");
    stdout.write("aGk=", "base64");
    stdout.write(new Uint8Array([33]));
    // a character in several pieces
    for (const byte of new TextEncoder().encode("日")) stdout.write(new Uint8Array([byte]));
    expect(shownText(written())).toBe("éhi!日");
  });

  it("gives the exact bytes to another program, and whole characters to a terminal", () => {
    const halves = [Buffer.from("日").subarray(0, 1), Buffer.from("日").subarray(1)];
    const toProgram = streams();
    for (const half of halves) toProgram.stdout.write(half);
    toProgram.stdout.write(new Uint8Array([0xff]));
    expect([...textToBytes(toProgram.written())]).toEqual([...Buffer.from("日"), 0xff]);

    const toTerminal = streams();
    toTerminal.stdout.isTTY = true;
    toTerminal.stdout.write(halves[0]);
    expect(toTerminal.written()).toBe("");
    toTerminal.stdout.write(halves[1]);
    expect(toTerminal.written()).toBe("日");
  });

  it("can be written to again after it ended", async () => {
    const { stdout, written } = streams();
    const events: string[] = [];
    for (const name of ["finish", "close"]) stdout.on(name, () => events.push(name));
    stdout.end("a");
    expect(stdout.writableEnded).toBe(true);
    await wait();
    expect([events, stdout.writable]).toEqual([["finish", "close"], true]);
    stdout.write("b");
    stdout.destroy();
    await wait();
    stdout.write("c");
    expect(written()).toBe("abc");
  });

  it("doesn't end with what is piped to it", async () => {
    const { stdout, written } = streams();
    Readable.from(["a", "b"]).pipe(stdout);
    await wait();
    stdout.write("c");
    expect(written()).toBe("abc");
  });
});

describe("process.stdin", () => {
  it("keeps the input until someone reads it", async () => {
    const { stdin } = streams();
    stdin._feedData("a");
    stdin._feedData("b");
    stdin._feedEnd();
    const seen: unknown[] = [];
    stdin.on("data", (chunk) => seen.push(chunk.toString()));
    // added later, but nothing is lost
    expect(seen).toEqual([]);
    for (const name of ["end", "close"]) stdin.on(name, () => seen.push(name));
    await wait();
    expect(seen).toEqual(["a", "b", "end", "close"]);
  });
});

describe("a script in a terminal", () => {
  afterEach(() => {
    clearStreamingCallbacks();
    takeStdinBacklog();
  });

  /** Runs it and types `input` (null is the end) once it has printed something. */
  async function run(source: string, input: Array<string | null> = [], isTTY = true) {
    const volume = new MemoryVolume();
    volume.writeFileSync("/app.mjs", source);
    initShellExec(volume, { cwd: "/" });
    const stop = new AbortController();
    const rawModes: boolean[] = [];
    let output = "";
    setStreamingCallbacks({
      onStdout: (text) => (output += text),
      signal: stop.signal,
      getCols: () => 70,
      getRows: () => 20,
      onRawModeChange: (raw) => rawModes.push(raw),
      isTTY: { stdin: isTTY, stdout: isTTY, stderr: isTTY },
    });
    const env = { HOME: "/home", PATH: "/usr/bin", TERM: "xterm-256color", COLORTERM: "truecolor" };
    const ended = executeNodeBinary("/app.mjs", [], {
      cwd: "/", env, volume, exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });
    for (let i = 0; i < 100 && !output; i++) await wait(10);
    for (const text of input) {
      if (text === null) endStdin();
      else sendStdin(text);
      await wait(10);
    }
    const tooLong = nativeTimers.setTimeout(() => {
      output += "(still runs)";
      stop.abort();
    }, 3000);
    await ended;
    clearTimeout(tooLong);
    return { output, rawModes };
  }

  it("knows the terminal", async () => {
    const source = `import tty from 'node:tty'; import { styleText } from 'node:util';
      console.log([0, 1, 2, 3].map(tty.isatty).join(), process.stdout.columns, process.stdout.getColorDepth(), JSON.stringify(styleText('red', 'x')));`;
    expect((await run(source)).output).toBe('true,true,true,false 70 24 "\\u001b[31mx\\u001b[39m"\n');
    expect((await run(source, [], false)).output).toBe('false,false,false,false 80 1 "x"\n');
  });

  it("reads from it, and ends when it stops reading", async () => {
    const { output, rawModes } = await run(
      `process.stdin.setRawMode(true); console.log('ready');
       process.stdin.on('data', (key) => {
         console.log(process.stdin.isRaw, key);
         if (key.toString() === 'q') { process.stdin.setRawMode(false); process.stdin.pause(); }
       });`,
      ["\x1b[A", "q"],
    );
    expect(output).toBe("ready\ntrue <Buffer 1b 5b 41>\ntrue <Buffer 71>\n");
    expect(rawModes).toEqual([true, false]);
  });

  it.each([
    ["pipe", "process.stdin.pipe(process.stdout); process.stdin.on('end', () => console.log('end'));", "ab\nend\n"],
    ["pipeline", "import { pipeline } from 'node:stream/promises'; await pipeline(process.stdin, process.stdout); console.log('end');", "ab\nend\n"],
    ["for await", "let all = ''; for await (const chunk of process.stdin) all += chunk; console.log(JSON.stringify(all));", '"ab\\n"\n'],
    ["readable", "process.stdin.on('readable', () => { let c; while ((c = process.stdin.read())) process.stdout.write(c); });", "ab\n"],
  ])("gives its input to %s", async (_name, source, expected) => {
    const { output } = await run(`console.log('ready'); ${source}`, ["a", "b\n", null]);
    expect(output).toBe(`ready\n${expected}`);
  });

  it("asks a question", async () => {
    const source = `import { createInterface } from 'node:readline/promises';
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      console.log('hello', await rl.question('name? ')); rl.close();`;
    const { output, rawModes } = await run(source, ["a", "b", "\x7f", "c", "\r"]);
    expect(output).toBe("\x1b[1G\x1b[0Jname? \x1b[7Gab\x1b[1G\x1b[0Jname? a\x1b[8Gc\r\nhello ac\n");
    expect(rawModes).toEqual([true, false]);
  });

  it("opens streams of its own on the terminal (@clack/prompts does)", async () => {
    const source = `import tty from 'node:tty'; import { Writable } from 'node:stream';
      const output = new tty.WriteStream(0), input = new tty.ReadStream(0);
      output.write('ready ' + [output.isTTY, output.columns, output instanceof Writable] + '\\n');
      input.on('data', (key) => { output.write('got ' + key); input.pause(); });
      try { new tty.WriteStream(9); } catch (error) { console.log(error.code); }`;
    expect((await run(source, ["x"])).output).toBe("ready true,70,true\nERR_TTY_INIT_FAILED\ngot x");
  });

  it("ends a child's output before its 'close' event", async () => {
    const source = `import { spawn } from 'node:child_process';
      const child = spawn('echo', ['hi']); const seen = [];
      child.stdout.on('data', (text) => seen.push(String(text)));
      child.stdout.on('end', () => seen.push('end'));
      child.on('exit', () => seen.push('exit'));
      child.on('close', (code) => console.log(JSON.stringify([...seen, code])));`;
    const { output } = await run(source);
    const events = JSON.parse(output);
    expect(events.filter((event: unknown) => event !== "exit")).toEqual(["hi\n", "end", 0]);
    expect(events).toContain("exit");
  });
});

describe("colours", () => {
  const depth = (env: Record<string, string>) => tty.WriteStream.prototype.getColorDepth(env);

  it("depend on the environment", () => {
    expect([
      depth({ TERM: "xterm-256color", COLORTERM: "truecolor" }),
      depth({ TERM: "xterm-256color" }),
      depth({ TERM: "xterm" }),
      depth({ TERM: "dumb" }),
      depth({ TERM: "xterm-256color", NO_COLOR: "" }),
      depth({ FORCE_COLOR: "3" }),
      depth({ CI: "1", GITHUB_ACTIONS: "1" }),
      depth({}),
    ]).toEqual([24, 8, 4, 1, 1, 24, 24, 1]);
    expect(tty.WriteStream.prototype.hasColors(256, { TERM: "xterm" })).toBe(false);
    expect(() => tty.WriteStream.prototype.hasColors("a")).toThrow('The "count" argument must be of type number.');
  });

  it("styleText goes on with the outer style after an inner one", () => {
    const always = { validateStream: false };
    const inner = styleText("blue", "b", always);
    expect(styleText("red", `a${inner}c`, always)).toBe("\x1b[31ma\x1b[34mb\x1b[31mc\x1b[39m");
    expect(styleText(["bold", "red"], "x", always)).toBe("\x1b[1m\x1b[31mx\x1b[39m\x1b[22m");
    expect(() => styleText("nope", "x")).toThrow("The argument 'format' must be one of: 'reset', 'bold'");
  });
});
