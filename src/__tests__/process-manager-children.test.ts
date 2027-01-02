import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ProcessManager } from "../threading/process-manager";
import { SyncChannelController, SyncChannelWorker } from "../threading/sync-channel";
import { createBrowserHost, resetRuntimeHost, setRuntimeHost } from "../host";
import type { VolumeChange } from "../helpers/volume-changes";

// stands in for a process worker: records what the main thread sends it
class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  messages: any[] = [];
  listeners: Array<(event: MessageEvent) => void> = [];

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
  }

  terminate(): void {}
  addEventListener(type: string, fn: (event: MessageEvent) => void): void {
    if (type === "message") this.listeners.push(fn);
  }
  removeEventListener(): void {}

  // a message from the worker to the main thread
  send(data: unknown): void {
    for (const fn of this.listeners) fn({ data } as MessageEvent);
  }
}

const resizes = (worker: FakeWorker) =>
  worker.messages.filter((m) => m?.type === "resize").map((m) => [m.cols, m.rows]);

beforeEach(() => {
  resetRuntimeHost();
  setRuntimeHost({ ...createBrowserHost(), createWorker: () => new FakeWorker() });
});

afterEach(() => {
  resetRuntimeHost();
  FakeWorker.instances = [];
});

describe("stdin for child processes", () => {
  it("ends the stdin of children that inherit it, not of piped ones", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const shell = manager.spawn({ command: "sh", args: [], cwd: "/", env: {} });
    const spawnChild = (requestId: number, stdio: unknown) => {
      shell.emit("spawn-request", { type: "spawn-request", requestId, command: "node", args: ["a.js"], cwd: "/", env: {}, stdio });
      return FakeWorker.instances.at(-1)!;
    };
    const inherited = spawnChild(1, "inherit");
    const piped = spawnChild(2, "pipe");
    const ends = (worker: FakeWorker) => worker.messages.filter((m) => m?.type === "stdin" && m.end).length;

    shell.endStdin();
    expect(ends(inherited)).toBe(1);
    expect(ends(piped)).toBe(0);
  });
});

describe("node options for child processes", () => {
  it("passes execArgv to the child, apart from its arguments", async () => {
    const manager = new ProcessManager(new MemoryVolume());
    const shell = manager.spawn({ command: "sh", args: [], cwd: "/", env: {} });
    const execArgv = ["--conditions", "dev"];
    shell.emit("spawn-request", {
      type: "spawn-request", requestId: 1, command: "node", args: ["a.js", "--flag"], cwd: "/", env: {}, stdio: "pipe", execArgv,
    });
    const child = FakeWorker.instances.at(-1)!;
    child.send({ type: "ready", pid: 2 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(child.messages.find((m) => m?.type === "exec")).toMatchObject({
      filePath: "a.js", args: ["--flag"], isShell: false, execArgv,
    });
  });
});

describe("terminal size for child processes", () => {
  it("starts a child that shares the terminal at its size and relays resizes", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const shell = manager.spawn({ command: "sh", args: [], cwd: "/", env: {} });
    const shellWorker = FakeWorker.instances.at(-1)!;
    shell.resize(120, 40);

    const spawnChild = (requestId: number, stdio: unknown) => {
      shell.emit("spawn-request", {
        type: "spawn-request",
        requestId,
        command: "node",
        args: ["tui.js"],
        cwd: "/",
        env: {},
        stdio,
      });
      return FakeWorker.instances.at(-1)!;
    };
    const tty = spawnChild(1, "inherit");
    const piped = spawnChild(2, "pipe");
    const stdoutOnly = spawnChild(3, ["pipe", "inherit", "pipe"]);
    expect(new Set([shellWorker, tty, piped, stdoutOnly]).size).toBe(4);

    // the child's first size is the terminal's, not the 80x24 default
    expect(resizes(tty)).toEqual([[120, 40]]);
    expect(resizes(stdoutOnly)).toEqual([[120, 40]]);
    expect(resizes(piped)).toEqual([]);

    shell.resize(150, 50);
    expect(resizes(tty)).toEqual([[120, 40], [150, 50]]);
    expect(resizes(stdoutOnly)).toEqual([[120, 40], [150, 50]]);
    expect(resizes(piped)).toEqual([]);
  });
});

describe("child process environment", () => {
  it("drops undefined values and stringifies the rest, like node", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const env = { KEPT: "yes", GONE: undefined, COUNT: 3 } as unknown as Record<string, string>;
    manager.spawn({ command: "sh", args: [], cwd: "/", env });
    const init = FakeWorker.instances.at(-1)!.messages.find((m) => m?.type === "init");
    expect(init.env).toEqual({ KEPT: "yes", COUNT: "3" });
    expect("GONE" in init.env).toBe(false);
  });
});

describe("worker_threads children", () => {
  it("ends a thread's workers when the thread exits, so its exit is not held forever", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const owner = manager.spawn({ command: "node", args: ["build.js"], cwd: "/", env: {} });
    const ownerWorker = FakeWorker.instances.at(-1)!;
    const exits: number[] = [];
    owner.on("exit", (code: number) => exits.push(code));

    // new Worker(...) that the owner unref()s while it still listens on parentPort
    owner.emit("workerthread-request", {
      type: "workerthread-request",
      requestId: 1,
      modulePath: "/analyse.js",
      args: [],
      cwd: "/",
      env: {},
      workerData: null,
      threadId: 1,
    });
    const threadWorker = FakeWorker.instances.at(-1)!;
    expect(threadWorker).not.toBe(ownerWorker);

    ownerWorker.send({ type: "exit", exitCode: 0 });
    expect(exits).toEqual([]);
    expect(threadWorker.messages).toContainEqual({ type: "signal", signal: "SIGTERM" });

    threadWorker.send({ type: "exit", exitCode: 130 });
    expect(exits).toEqual([0]);
  });
});

describe("worker.terminate()", () => {
  const startThread = (owner: any, requestId: number) => {
    owner.emit("workerthread-request", {
      type: "workerthread-request",
      requestId,
      modulePath: "/thread.js",
      args: [],
      cwd: "/",
      env: {},
      workerData: null,
      threadId: requestId,
    });
    return FakeWorker.instances.at(-1)!;
  };
  const childExits = (worker: FakeWorker) =>
    worker.messages.filter((m) => m?.type === "child-exit").map((m) => [m.requestId, m.exitCode]);

  it("stops only that thread, at once, and reports exit code 1", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const owner = manager.spawn({ command: "node", args: ["main.js"], cwd: "/", env: {} });
    const ownerWorker = FakeWorker.instances.at(-1)!;
    const first = startThread(owner, 1);
    const second = startThread(owner, 2);
    const stopped: FakeWorker[] = [];
    for (const worker of [first, second]) worker.terminate = () => { stopped.push(worker); };

    // no answer from the thread is needed, as in a busy loop
    ownerWorker.send({ type: "child-signal", requestId: 1, signal: "SIGKILL" });
    expect(stopped).toEqual([first]);
    expect(childExits(ownerWorker)).toEqual([[1, 1]]);

    ownerWorker.send({ type: "child-signal", requestId: 1, signal: "SIGKILL" });
    expect(childExits(ownerWorker)).toEqual([[1, 1]]);

    // a thread that exits by itself keeps its code
    second.send({ type: "exit", exitCode: 3 });
    expect(childExits(ownerWorker)).toEqual([[1, 1], [2, 3]]);
  });

  it("stops the threads the thread started, and lets its owner exit", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const owner = manager.spawn({ command: "node", args: ["main.js"], cwd: "/", env: {} });
    const ownerWorker = FakeWorker.instances.at(-1)!;
    const exits: number[] = [];
    owner.on("exit", (code: number) => exits.push(code));
    const thread = startThread(owner, 1);
    const threadPid = manager.listProcesses().at(-1)!.pid;
    const nested = startThread(manager.getProcess(threadPid), 1);
    const stopped: FakeWorker[] = [];
    for (const worker of [thread, nested]) worker.terminate = () => { stopped.push(worker); };

    ownerWorker.send({ type: "child-signal", requestId: 1, signal: "SIGKILL" });
    expect(new Set(stopped)).toEqual(new Set([thread, nested]));
    expect(childExits(ownerWorker)).toEqual([[1, 1]]);

    ownerWorker.send({ type: "exit", exitCode: 0 });
    expect(exits).toEqual([0]);
  });
});

describe("fork IPC lifecycle", () => {
  it("closes IPC when the parent finishes without killing the child's own work", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const owner = manager.spawn({ command: "node", args: ["parent.js"], cwd: "/", env: {} });
    const ownerWorker = FakeWorker.instances.at(-1)!;
    const exits: number[] = [];
    owner.on("exit", code => exits.push(code));
    owner.emit("spawn-request", { type: "spawn-request", requestId: 1, command: "node", args: ["/child.js"], cwd: "/", env: {}, stdio: "pipe", ipc: "json" });
    const childWorker = FakeWorker.instances.at(-1)!;
    childWorker.send({ type: "ready", pid: 2 });
    ownerWorker.send({ type: "exit", exitCode: 0 });
    expect(childWorker.messages).toContainEqual({ type: "ipc-disconnect" });
    expect(childWorker.messages.some(message => message.type === "signal")).toBe(false);
    expect(exits).toEqual([]);
    childWorker.send({ type: "exit", exitCode: 0 });
    expect(exits).toEqual([0]);
  });

  it("relays explicit disconnects in both directions", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const owner = manager.spawn({ command: "node", args: ["parent.js"], cwd: "/", env: {} });
    const ownerWorker = FakeWorker.instances.at(-1)!;
    owner.emit("spawn-request", { type: "spawn-request", requestId: 5, command: "node", args: ["/child.js"], cwd: "/", env: {}, stdio: "pipe", ipc: "json" });
    const childWorker = FakeWorker.instances.at(-1)!;
    childWorker.send({ type: "ready", pid: 2 });
    ownerWorker.send({ type: "ipc-disconnect", targetRequestId: 5 });
    expect(childWorker.messages).toContainEqual({ type: "ipc-disconnect" });
    childWorker.send({ type: "ipc-disconnect" });
    expect(ownerWorker.messages).toContainEqual({ type: "ipc-disconnect", targetRequestId: 5 });
  });

  it("relays a disconnect that comes while the child starts", () => {
    const manager = new ProcessManager(new MemoryVolume());
    manager.spawn({ command: "node", args: ["parent.js"], cwd: "/", env: {} });
    const ownerWorker = FakeWorker.instances.at(-1)!;
    ownerWorker.send({ type: "spawn-request", requestId: 5, command: "node", args: ["/child.js"], cwd: "/", env: {}, stdio: "pipe", ipc: "json" });
    const childWorker = FakeWorker.instances.at(-1)!;
    ownerWorker.send({ type: "ipc-message", targetRequestId: 5, data: "last" });
    ownerWorker.send({ type: "ipc-disconnect", targetRequestId: 5 });
    childWorker.send({ type: "ready", pid: 2 });
    expect(childWorker.messages.slice(-3).map(message => message.type)).toEqual(["ipc-message", "exec", "ipc-disconnect"]);
  });

  it("delivers EOF after exec when the child only becomes ready after its parent exits", () => {
    const manager = new ProcessManager(new MemoryVolume());
    const owner = manager.spawn({ command: "node", args: ["parent.js"], cwd: "/", env: {} });
    const ownerWorker = FakeWorker.instances.at(-1)!;
    owner.emit("spawn-request", { type: "spawn-request", requestId: 6, command: "node", args: ["/child.js"], cwd: "/", env: {}, stdio: "pipe", ipc: "json" });
    const childWorker = FakeWorker.instances.at(-1)!;
    ownerWorker.send({ type: "exit", exitCode: 0 });
    expect(childWorker.messages.some(message => message.type === "ipc-disconnect")).toBe(false);
    childWorker.send({ type: "ready", pid: 2 });
    expect(childWorker.messages.slice(-2).map(message => message.type)).toEqual(["exec", "ipc-disconnect"]);
  });
});

/** A program with a worker that runs, and a way to ask the main thread something it waits for. */
function runProgram() {
  const volume = new MemoryVolume();
  const manager = new ProcessManager(volume);
  const channel = new SyncChannelController();
  manager.setSyncBuffer(channel.buffer);
  const waiting = new SyncChannelWorker(channel.buffer);
  const owner = manager.spawn({ command: "node", args: ["/parent.js"], cwd: "/", env: {} });
  const worker = FakeWorker.instances.at(-1)!;
  worker.send({ type: "ready", pid: owner.pid });
  let requestId = 0;
  return {
    volume, manager, owner, worker,
    start(request: object = {}) {
      requestId++;
      worker.send({ type: "spawn-request", requestId, command: "node", args: ["/child.js"], cwd: "/", env: {}, stdio: "pipe", ...request });
      const child = FakeWorker.instances.at(-1)!;
      child.send({ type: "ready", pid: 0 });
      return { child, requestId };
    },
    /** What it answers. It has to come at once, as this thread is the one that waits. */
    ask(message: object) {
      const syncSlot = waiting.allocateSlot();
      worker.send({ ...message, syncSlot });
      return waiting.waitForResult(syncSlot, 1000);
    },
    /** Waits for a program; `play` plays its worker. */
    runSync(request: object, play: (child: FakeWorker) => void) {
      const syncSlot = waiting.allocateSlot();
      worker.send({ type: "spawn-sync", command: "node", args: ["/child.js"], cwd: "/", env: {}, stdio: "pipe", stdin: [], stdinEnded: true, syncSlot, ...request });
      play(FakeWorker.instances.at(-1)!);
      return () => waiting.waitForResult(syncSlot, 1000);
    },
  };
}
const ofType = (worker: FakeWorker, type: string) => worker.messages.filter((message) => message?.type === type);

describe("the place of a process", () => {
  it("has the number that its parent gave it, and knows its parent", () => {
    const { owner, start } = runProgram();
    const { child } = start({ pid: 1234 });
    const other = start({ pid: 1235, parentPid: 77, stdio: "inherit" }).child;
    const [place, otherPlace] = [child, other].map((worker) => ofType(worker, "init")[0].place);
    expect(place).toMatchObject({ pid: 1234, parentPid: owner.pid, hasWholeEnv: true, stdinIsPipe: true });
    expect(otherPlace).toMatchObject({ pid: 1235, parentPid: 77 });
    expect(place.firstChildPid).not.toBe(otherPlace.firstChildPid);
  });

  it("is shown by ps, with the shells inside it", () => {
    const { owner, worker, start, ask } = runProgram();
    start({ pid: 1234 });
    worker.send({ type: "shell-announce", pid: 1300, command: "npm test" });
    start({ pid: 1301, parentPid: 1300, command: "ls", args: ["-l"] });
    const list = () => JSON.parse(ask({ type: "process-list" }).stdout).map(({ pid, parentPid, command }: any) => [pid, parentPid, command]);
    expect(list()).toEqual([
      [owner.pid, 0, "node /parent.js"],
      [1234, owner.pid, "node /child.js"],
      [1300, owner.pid, "/bin/sh -c npm test"],
      [1301, 1300, "ls -l"],
    ]);
    worker.send({ type: "shell-announce", pid: 1300, command: null });
    expect(list().map(([pid, parentPid]: number[]) => [pid, parentPid])).toEqual([[owner.pid, 0], [1234, owner.pid], [1301, 1]]);
  });
});

describe("a program that is waited for", () => {
  it("leaves those alone that run already", () => {
    const { worker, start, runSync } = runProgram();
    const { child, requestId } = start({ ipc: "json" });
    runSync({}, (waited) => {
      waited.send({ type: "ready", pid: 0 });
      waited.send({ type: "exit", exitCode: 0, stdout: "", stderr: "" });
    })();
    worker.send({ type: "ipc-message", targetRequestId: requestId, data: "hello" });
    worker.send({ type: "child-stdin", requestId, data: "input" });
    expect(ofType(child, "ipc-message")).toEqual([{ type: "ipc-message", data: "hello" }]);
    expect(ofType(child, "stdin")).toHaveLength(1);
  });
});

describe("signals between programs", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("end one that doesn't listen, and leave one that does", () => {
    const { worker, start } = runProgram();
    const first = start({ pid: 1234 });
    const second = start({ pid: 1235 });
    second.child.send({ type: "signal-listeners", signals: ["SIGTERM"] });
    for (const { requestId } of [first, second]) worker.send({ type: "child-signal", requestId, signal: "SIGTERM" });
    for (const { child } of [first, second]) {
      expect(ofType(child, "signal")).toEqual([{ type: "signal", signal: "SIGTERM", fromProgram: true }]);
    }
    vi.advanceTimersByTime(1000);
    expect(ofType(worker, "child-exit")).toEqual([{ type: "child-exit", requestId: first.requestId, exitCode: 143, signal: "SIGTERM" }]);
    worker.send({ type: "child-signal", requestId: second.requestId, signal: "SIGKILL" });
    expect(ofType(worker, "child-exit")[1]).toMatchObject({ requestId: second.requestId, exitCode: 137, signal: "SIGKILL" });
  });

  it("can go to any process, and say whether there is one", () => {
    const { worker, start, ask } = runProgram();
    const { child } = start({ pid: 1234 });
    const kill = (pid: number, signal: string | 0) => ask({ type: "process-kill", pid, signal }).exitCode;
    expect([kill(1234, 0), kill(4321, 0), kill(4321, "SIGTERM")]).toEqual([0, 1, 1]);
    expect(ofType(child, "signal")).toEqual([]);
    expect(kill(1234, "SIGINT")).toBe(0);
    expect(ofType(child, "signal")).toHaveLength(1);
    worker.send({ type: "shell-announce", pid: 1300, command: "sleep 9" });
    expect(kill(1300, "SIGTERM")).toBe(0);
    expect(ofType(worker, "signal")).toEqual([{ type: "signal", signal: "SIGTERM", shellPid: 1300 }]);
  });

  it("reach a detached one with all that it started", () => {
    const { start, ask } = runProgram();
    const { child } = start({ pid: 1234, detached: true });
    child.send({ type: "spawn-request", requestId: 1, pid: 1240, command: "node", args: ["/c.js"], cwd: "/", env: {}, stdio: "pipe" });
    const grandchild = FakeWorker.instances.at(-1)!;
    grandchild.send({ type: "ready", pid: 0 });
    start({ pid: 1235 });
    const kill = (pid: number) => ask({ type: "process-kill", pid, signal: "SIGTERM" }).exitCode;
    // one that isn't detached has no group of its own
    expect([kill(-1234), kill(-1235)]).toEqual([0, 1]);
    expect([child, grandchild].map((worker) => ofType(worker, "signal").length)).toEqual([1, 1]);
  });
});

describe("detached children", () => {
  it("don't keep the process that started them", () => {
    const { owner, worker, start } = runProgram();
    const exits: number[] = [];
    owner.on("exit", (code) => exits.push(code));
    const { child } = start({ detached: true });
    worker.send({ type: "exit", exitCode: 0 });
    expect(exits).toEqual([0]);
    expect(ofType(child, "signal")).toEqual([]);
  });
});

describe("output of a child that goes to a file", () => {
  it("is there when the child has ended, whatever the parent does", () => {
    const { volume, worker, start } = runProgram();
    volume.writeFileSync("/out.log", "before\n");
    const { child } = start({ detached: true, files: { 1: "/out.log", 2: "/out.log" } });
    child.send({ type: "stdout", data: "one\n" });
    worker.send({ type: "exit", exitCode: 0 });
    child.send({ type: "stderr", data: "two\n" });
    child.send({ type: "exit", exitCode: 0 });
    expect(volume.readFileSync("/out.log", "utf8")).toBe("before\none\ntwo\n");
    expect(ofType(worker, "child-output")).toEqual([]);
  });
});

describe("a process that waits for a child", () => {
  it("gets its output and how it ended", () => {
    const { runSync } = runProgram();
    const result = runSync({}, (child) => {
      child.send({ type: "ready", pid: 0 });
      child.send({ type: "stdout", data: "out \udcff" });
      child.send({ type: "stderr", data: "err" });
      child.send({ type: "exit", exitCode: 3 });
    });
    expect(result()).toMatchObject({ exitCode: 3, stdout: "out \udcff", stderr: "err" });
  });

  it("stops one that says too much, or takes too long", () => {
    vi.useFakeTimers();
    try {
      const { runSync } = runProgram();
      const long = runSync({ maxBuffer: 4, killSignal: "SIGKILL" }, (child) => {
        child.send({ type: "ready", pid: 0 });
        child.send({ type: "stdout", data: "123456" });
      });
      expect(long()).toMatchObject({ error: "ENOBUFS", signal: "SIGKILL", stdout: "123456" });
      const slow = runSync({ timeout: 50 }, (child) => child.send({ type: "ready", pid: 0 }));
      vi.advanceTimersByTime(1000);
      expect(slow()).toMatchObject({ error: "ETIMEDOUT", signal: "SIGTERM" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the files that changed meanwhile, and gets them once", () => {
    const { owner, worker, runSync, ask } = runProgram();
    const before = worker.messages.length;
    const change = (change: VolumeChange) => owner.sendChange(change);
    runSync({ catchesUp: true }, (child) => {
      child.send({ type: "ready", pid: 0 });
      change({ kind: "directory", path: "/new" });
      change({ kind: "file", path: "/new/a.js", content: new ArrayBuffer(3) });
      change({ kind: "gone", path: "/old.js" });
      child.send({ type: "exit", exitCode: 0 });
    })();
    expect(worker.messages.slice(before).filter(({ type }) => type.startsWith("vfs"))).toEqual([]);
    expect(JSON.parse(ask({ type: "vfs-catch-up" }).stdout)).toMatchObject({
      // (it reads what is in the files when it needs it)
      changes: [{ kind: "directory", path: "/new" }, { kind: "stale", path: "/new/a.js", size: 3 }, { kind: "gone", path: "/old.js" }],
    });
    change({ kind: "file", path: "/later.js", content: new ArrayBuffer(1) });
    expect(ofType(worker, "vfs-sync").map(({ change }) => change.path)).toEqual(["/later.js"]);
  });
});
