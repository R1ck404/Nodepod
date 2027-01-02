import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnChildOptions } from "../helpers/process-host";
import { MemoryVolume } from "../memory-volume";
import * as childProcessPolyfill from "../polyfills/child_process";
import { Buffer } from "../polyfills/buffer";
import { promisify } from "../polyfills/util";
import { ScriptEngine, setChildProcessPolyfill } from "../script-engine";
import { createProcessContext, setActiveContext } from "../threading/process-context";

const { default: childProcess, initShellExec, setSpawnChildCallback } = childProcessPolyfill;
const { ChildProcess, exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } = childProcess;

setChildProcessPolyfill(childProcessPolyfill);

let volume: MemoryVolume;
beforeEach(() => {
  volume = new MemoryVolume();
  volume.mkdirSync("/app", { recursive: true });
  volume.writeFileSync("/app/a.txt", "one\ntwo\n");
  initShellExec(volume, { cwd: "/app" });
});
afterEach(() => {
  setSpawnChildCallback(null);
  setActiveContext(null);
});

it("names no request when it waits: the numbers of those belong to children that go on", () => {
  const postMessage = vi.fn();
  vi.stubGlobal("self", { postMessage });
  const result = { exitCode: 3, stdout: "out", stderr: "" };
  childProcessPolyfill.setSyncChannel({ allocateSlot: () => 0, waitForResult: () => result } as any);
  try {
    volume.writeFileSync("/app/a.js", "");
    expect(spawnSync("node", ["a.js"], { encoding: "utf8" })).toMatchObject({ status: 3, stdout: "out" });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "spawn-sync", command: "node" }));
    expect(postMessage.mock.calls[0][0]).not.toHaveProperty("requestId");
  } finally {
    childProcessPolyfill.setSyncChannel(null as any);
    vi.unstubAllGlobals();
  }
});

const code = (value: string) => expect.objectContaining({ code: value });
const event = (target: any, name: string) => new Promise<any[]>((resolve) => target.once(name, (...args: any[]) => resolve(args)));
const collected = (run: (done: (...args: any[]) => void) => void) =>
  new Promise<{ error: any; stdout: any; stderr: any }>((resolve) =>
    run((error, stdout, stderr) => resolve({ error, stdout, stderr })));
async function textOf(stream: any): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

/** A worker that the test plays: it says what was asked, and ends it. */
function playWorkers() {
  const workers: any[] = [];
  setSpawnChildCallback((command, args, options) => {
    let end!: (result: { exitCode: number; signal?: string | null }) => void;
    const operation: any = new Promise((resolve) => {
      end = ({ exitCode, signal = null }) => resolve({ pid: options!.pid!, exitCode, signal, stdout: "", stderr: "" });
    });
    const worker = {
      command, args, options: options as SpawnChildOptions, end, input: "", inputEnded: false,
      kill: vi.fn(() => true), sent: [] as unknown[], disconnect: vi.fn(),
    };
    Object.assign(operation, {
      kill: worker.kill,
      writeStdin: (text: string) => (worker.input += text),
      endStdin: () => (worker.inputEnded = true),
      send: (message: unknown) => worker.sent.push(message),
      disconnect: worker.disconnect,
    });
    workers.push(worker);
    return operation;
  });
  return workers;
}

describe("spawn", () => {
  it("gives a program its input, and its output back", async () => {
    const child = spawn("cat");
    expect(child).toBeInstanceOf(ChildProcess);
    expect(child.pid).toBeGreaterThan(0);
    child.stdin.write("hello ");
    child.stdin.end("world");
    expect(await textOf(child.stdout)).toBe("hello world");
    expect([child.exitCode, child.signalCode, child.killed]).toEqual([0, null, false]);
  });

  it("tells when it starts, exits and closes, in that order", async () => {
    const events: string[] = [];
    const child = spawn("ls", ["/nowhere"]);
    for (const name of ["spawn", "exit", "close"]) child.on(name, (...args: unknown[]) => events.push([name, ...args].join(" ")));
    child.stdout.resume();
    const stderr = textOf(child.stderr);
    await event(child, "close");
    expect(events).toEqual(["spawn", "exit 2 ", "close 2 "]);
    expect(await stderr).toContain("/nowhere");
  });

  it("gives an error for a program or folder that doesn't exist", async () => {
    const child = spawn("no-such-program", ["x"]);
    expect(child.pid).toBe(undefined);
    const [error] = await event(child, "error");
    expect(error).toMatchObject({
      code: "ENOENT", errno: -2, syscall: "spawn no-such-program", path: "no-such-program", spawnargs: ["x"],
      message: "spawn no-such-program ENOENT",
    });
    expect((await event(spawn("ls", { cwd: "/nowhere" }), "error"))[0]).toMatchObject({ code: "ENOENT" });
  });

  it("refuses what can't be right", () => {
    for (const [args, expected] of [
      [[""], "ERR_INVALID_ARG_VALUE"],
      [[1], "ERR_INVALID_ARG_TYPE"],
      [["ls", 1], "ERR_INVALID_ARG_TYPE"],
      [["ls", [], 1], "ERR_INVALID_ARG_TYPE"],
      [["ls\0"], "ERR_INVALID_ARG_VALUE"],
      [["ls", ["a\0"]], "ERR_INVALID_ARG_VALUE"],
      [["ls", { cwd: 1 }], "ERR_INVALID_ARG_TYPE"],
      [["ls", { shell: 1 }], "ERR_INVALID_ARG_TYPE"],
      [["ls", { detached: 1 }], "ERR_INVALID_ARG_TYPE"],
      [["ls", { stdio: "what" }], "ERR_INVALID_ARG_VALUE"],
      [["ls", { timeout: -1 }], "ERR_OUT_OF_RANGE"],
      [["ls", { killSignal: "SIGNOT" }], "ERR_UNKNOWN_SIGNAL"],
      [["ls", { signal: 1 }], "ERR_INVALID_ARG_TYPE"],
    ] as const) {
      expect(() => spawn(...args), JSON.stringify(args)).toThrow(code(expected));
    }
  });

  it("asks a worker to run node, with all it needs to know", async () => {
    const workers = playWorkers();
    const child = spawn("node", ["--no-warnings", "b.js", "-x"], { cwd: "/app", env: { A: "1", B: undefined }, detached: true });
    const [worker] = workers;
    expect(worker).toMatchObject({
      command: "node", args: ["b.js", "-x"],
      options: { pid: child.pid, cwd: "/app", env: { A: "1" }, execArgv: ["--no-warnings"], detached: true, stdio: ["pipe", "pipe", "pipe"] },
    });
    child.stdin.end("in");
    worker.options.onStdout!("out");
    worker.options.onStderr!("err");
    const output = Promise.all([textOf(child.stdout), textOf(child.stderr)]);
    worker.end({ exitCode: 3 });
    expect(await event(child, "close")).toEqual([3, null]);
    expect(await output).toEqual(["out", "err"]);
    expect([worker.input, worker.inputEnded]).toEqual(["in", true]);
  });

  it("writes to another stream, a file, or nothing", async () => {
    expect(spawn("echo", ["x"], { stdio: "ignore" }).stdio).toEqual([null, null, null]);
    const reader = spawn("cat", { stdio: ["pipe", "pipe", "ignore"] });
    const writer = spawn("echo", ["through"], { stdio: ["ignore", reader.stdin, "ignore"] });
    writer.on("close", () => reader.stdin.end());
    expect(await textOf(reader.stdout)).toBe("through\n");
    setActiveContext(createProcessContext({ volume }));
    const engine = new ScriptEngine(volume, { cwd: "/app" });
    const inFile = engine.execute(`
      const fs = require("fs");
      const fd = fs.openSync("out.txt", "w");
      const child = require("child_process").spawn("echo", ["in a file"], { stdio: ["ignore", fd, "ignore"] });
      module.exports = new Promise((resolve) => child.on("close", () => resolve(fs.readFileSync("out.txt", "utf8"))));
    `).exports;
    expect(await inFile).toBe("in a file\n");
  });
});

describe("a child that is stopped", () => {
  it("gets the signal, and ends with it", async () => {
    const child = spawn("sleep", ["100"]);
    await event(child, "spawn");
    expect(child.kill(0)).toBe(true);
    expect(child.exitCode).toBe(null);
    expect(child.kill("SIGINT")).toBe(true);
    expect(child.killed).toBe(true);
    expect(await event(child, "exit")).toEqual([null, "SIGINT"]);
    expect(child.signalCode).toBe("SIGINT");
    expect(child.kill()).toBe(false);
  });

  it("passes the signal to the worker, which may go on", async () => {
    const workers = playWorkers();
    const child = spawn("node", ["b.js"]);
    expect(child.kill()).toBe(true);
    expect(workers[0].kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.exitCode).toBe(null);
    workers[0].end({ exitCode: 143, signal: "SIGTERM" });
    expect(await event(child, "exit")).toEqual([null, "SIGTERM"]);
  });

  it("is stopped after a time, or by an AbortController", async () => {
    expect(await event(spawn("sleep", ["100"], { timeout: 20 }), "exit")).toEqual([null, "SIGTERM"]);
    const controller = new AbortController();
    const child = spawn("sleep", ["100"], { signal: controller.signal, killSignal: "SIGKILL" });
    const failed = event(child, "error");
    const ended = event(child, "exit");
    controller.abort();
    expect((await failed)[0]).toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
    expect(await ended).toEqual([null, "SIGKILL"]);
  });
});

describe("exec and execFile", () => {
  it("give the output to the callback", async () => {
    expect(await collected((done) => exec("cat a.txt | wc -l; echo oops >&2", done))).toEqual({ error: null, stdout: "2\n", stderr: "oops\n" });
    expect(await collected((done) => execFile("echo", ["a b", "$HOME"], done))).toMatchObject({ error: null, stdout: "a b $HOME\n" });
    const { stdout } = await collected((done) => exec("cat a.txt", { encoding: "buffer" }, done));
    expect(Buffer.isBuffer(stdout) && stdout.toString()).toBe("one\ntwo\n");
  });

  it("say what went wrong", async () => {
    const { error, stdout } = await collected((done) => exec("echo before; echo why >&2; exit 4", done));
    expect(error).toMatchObject({ code: 4, killed: false, signal: null, cmd: "echo before; echo why >&2; exit 4" });
    expect(error.message).toBe("Command failed: echo before; echo why >&2; exit 4\nwhy\n");
    expect(stdout).toBe("before\n");
    // a shell says it itself
    expect((await collected((done) => exec("no-such-program", done))).error).toMatchObject({ code: 127 });
    expect((await collected((done) => execFile("no-such-program", done))).error).toMatchObject({ code: "ENOENT", cmd: "no-such-program" });
  });

  it("can write to the command", async () => {
    const result = collected((done) => {
      const child = exec("sort", done);
      child.stdin.write("b\na\n");
      child.stdin.end();
    });
    expect(await result).toMatchObject({ error: null, stdout: "a\nb\n" });
  });

  it("stop a command that takes too long or says too much", async () => {
    const slow = await collected((done) => exec("echo first; sleep 100", { timeout: 30, killSignal: "SIGKILL" }, done));
    expect(slow.error).toMatchObject({ killed: true, signal: "SIGKILL", code: null });
    const long = await collected((done) => exec("echo 12345678", { maxBuffer: 4 }, done));
    expect(long.error).toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    expect(long.stdout).toBe("1234");
  });

  it("are promises with util.promisify", async () => {
    const promise = promisify(exec as any)("echo hi") as any;
    expect(promise.child).toBeInstanceOf(ChildProcess);
    expect(await promise).toEqual({ stdout: "hi\n", stderr: "" });
    await expect(promisify(execFile as any)("ls", ["/nowhere"])).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("/nowhere") });
    expect(() => promisify(exec as any)(1)).toThrow(code("ERR_INVALID_ARG_TYPE"));
  });
});

describe("fork", () => {
  it("runs a file with a channel, and passes messages on", async () => {
    const workers = playWorkers();
    const child = fork("/app/b.js", ["x"], { execArgv: ["--no-warnings"], silent: true });
    const [worker] = workers;
    expect(worker).toMatchObject({ command: "node", args: ["/app/b.js", "x"], options: { ipc: "json", execArgv: ["--no-warnings"] } });
    expect([child.connected, child.send({ a: 1, b: undefined })]).toEqual([true, true]);
    expect(worker.sent).toEqual([{ a: 1 }]);
    const message = event(child, "message");
    worker.options.onMessage!({ b: 2 });
    expect((await message)[0]).toEqual({ b: 2 });
    const disconnected = event(child, "disconnect");
    child.disconnect();
    await disconnected;
    expect(worker.disconnect).toHaveBeenCalled();
    expect(child.connected).toBe(false);
    worker.end({ exitCode: 0 });
    expect(await event(child, "exit")).toEqual([0, null]);
  });

  it("needs the channel", () => {
    expect(() => fork("/app/b.js", { stdio: ["pipe", "pipe", "pipe"] })).toThrow(code("ERR_CHILD_PROCESS_IPC_REQUIRED"));
    expect(() => spawn("node", ["a.js"], { stdio: ["ipc", "ipc", "ipc"] })).toThrow(code("ERR_IPC_ONE_PIPE"));
  });
});

describe("while the program waits", () => {
  it("runs what is done at once, with its input", () => {
    expect(String(execSync("cat a.txt", { cwd: "/app" }))).toBe("one\ntwo\n");
    expect(execFileSync("cat", ["a.txt"], { encoding: "utf8" })).toBe("one\ntwo\n");
    expect(spawnSync("pwd", { cwd: "/app" })).toMatchObject({ status: 0, signal: null, stdout: Buffer.from("/app\n") });
  });

  it("gives or throws an error, as Node does", () => {
    expect(spawnSync("no-such-program", ["x"])).toMatchObject({
      status: null, pid: 0, output: null,
      error: { code: "ENOENT", errno: -2, syscall: "spawnSync no-such-program", path: "no-such-program", spawnargs: ["x"] },
    });
    expect(() => execFileSync("no-such-program")).toThrow(code("ENOENT"));
    expect(() => execSync("cat /nowhere", { stdio: "pipe" })).toThrow(expect.objectContaining({ status: 1 }));
    expect(() => execSync("ls", { maxBuffer: -1 })).toThrow(code("ERR_OUT_OF_RANGE"));
    expect(() => spawnSync("cat", { input: 1 })).toThrow(code("ERR_INVALID_ARG_TYPE"));
  });
});

describe("the module", () => {
  const run = (source: string) => new ScriptEngine(volume, { cwd: "/app" }).execute(source).exports as any;

  it("has what Node's has, with the same names", () => {
    const names = ["ChildProcess", "exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"];
    expect(run(`module.exports = Object.keys(require("child_process")).sort()`)).toEqual(names);
    expect(run(`const cp = require("node:child_process"); module.exports = Object.keys(cp).sort().map((name) => cp[name].name)`)).toEqual(names);
  });

  it("lets programs replace its functions", async () => {
    const original = childProcess.execFile;
    try {
      const calls = run(`
        const cp = require("child_process");
        const calls = [];
        cp.execFile = (file, ...rest) => calls.push(file);
        cp.exec("echo hi", () => {});
        module.exports = calls;
      `);
      expect(calls).toEqual(["echo hi"]);
      expect(childProcess.execFile).not.toBe(original);
    } finally {
      childProcess.execFile = original;
    }
  });
});
