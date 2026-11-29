import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRegistry } from "../helpers/event-loop";
import { createNapiWorkerFactory } from "../helpers/napi-wasm-worker";
import { MemoryVolume } from "../memory-volume";
import {
  Worker,
  getWorkerThreadForkCallback,
  setWorkerConstructorOverride,
  setWorkerThreadForkCallback,
  type WorkerThreadForkFn,
} from "../polyfills/worker_threads";

// Expected values are from Node 22. Both constructors are covered: the plain
// one, and the one script-engine installs over it.
describe.each(["plain", "override"])("worker_threads lifecycle (%s constructor)", (kind) => {
  let scripts: string[];
  let terminations: number;
  let exitThread: (code: number) => void;

  beforeEach(() => {
    scripts = [];
    terminations = 0;
    const fork: WorkerThreadForkFn = (script, options) => {
      scripts.push(script);
      exitThread = options.onExit;
      return {
        requestId: 1,
        postMessage() {},
        sendStdin() {},
        endStdin() {},
        terminate() { terminations++; },
      };
    };
    setWorkerThreadForkCallback(fork);
    setWorkerConstructorOverride(null);
    if (kind === "override") {
      const factory = createNapiWorkerFactory(
        new MemoryVolume(), (id) => id, {}, {}, getWorkerThreadForkCallback(), true,
      );
      setWorkerConstructorOverride((self, script, opts) => { factory.call(self, script, opts); });
    }
  });

  afterEach(() => setWorkerConstructorOverride(null));

  it("runs file: URLs by their decoded path, and leaves strings alone", () => {
    const code = "console.log('file:///a%20b')";
    const workers = [
      new Worker(new URL("file:///home/a%20b.mjs")),
      new Worker("/home/a%20b.mjs"),
      new Worker(code, { eval: true }),
    ];
    expect(scripts).toEqual(["/home/a b.mjs", "/home/a%20b.mjs", code]);
    for (const worker of workers) (worker as any)._elHandle.close();
  });

  it("rejects URLs that are not files", () => {
    expect(() => new Worker(new URL("http://localhost/w.mjs"))).toThrow(
      expect.objectContaining({ code: "ERR_INVALID_URL_SCHEME" }),
    );
    expect(scripts).toEqual([]);
  });

  it("emits exit once, before every pending terminate() resolves", async () => {
    const worker = new Worker("/w.mjs");
    const log: string[] = [];
    worker.on("exit", (code: number) => log.push(`exit ${code}`));
    const first = worker.terminate().then((code) => log.push(`first ${code}`));
    const second = worker.terminate().then((code) => log.push(`second ${code}`));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(log).toEqual([]); // the thread is still stopping
    expect(terminations).toBe(1);

    exitThread(1);
    await Promise.all([first, second]);
    expect(log).toEqual(["exit 1", "first 1", "second 1"]);
  });

  it("resolves undefined once the thread has exited", async () => {
    const worker = new Worker("/w.mjs");
    exitThread(3);
    expect(await worker.terminate()).toBeUndefined();
    expect(terminations).toBe(0);
  });

  it("keeps the event loop alive until a terminated thread exits, even after unref()", async () => {
    const before = getRegistry().activeRefedCount();
    const worker = new Worker("/w.mjs");
    worker.unref();
    expect(getRegistry().activeRefedCount()).toBe(before);
    const terminated = worker.terminate();
    expect(getRegistry().activeRefedCount()).toBe(before + 1);
    exitThread(1);
    await terminated;
    expect(getRegistry().activeRefedCount()).toBe(before);
  });
});
