import { describe, it, expect, vi } from "vitest";
import { MemoryVolume } from "../memory-volume";
import {
  endParentChannel, executeNodeBinary, initShellExec, receiveFromParent, setParentChannel,
} from "../polyfills/child_process";
import type { ShellContext } from "../shell/shell-types";

function runForked(code: string) {
  const vol = new MemoryVolume();
  vol.writeFileSync("/child.js", code);
  initShellExec(vol, { cwd: "/" });
  const ctx: ShellContext = {
    cwd: "/",
    env: { HOME: "/home", PATH: "/usr/bin", PWD: "/" },
    volume: vol,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  };
  setParentChannel({ transport: { send() {}, close() {} }, serialization: "json" });
  return executeNodeBinary("/child.js", [], ctx).finally(() => setParentChannel(null));
}

describe("forked child IPC channel", () => {
  it("does not keep a child that never listens for messages alive", async () => {
    const r = await runForked("console.log('done');");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("done");
  }, 10_000);

  it("keeps the child alive while it listens, and lets it go when it stops", async () => {
    const r = await runForked(
      [
        "const onMessage = () => {};",
        "process.on('message', onMessage);",
        "setTimeout(() => { console.log('still here'); process.off('message', onMessage); }, 50);",
      ].join("\n"),
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("still here");
  }, 10_000);

  it("gets what the parent did before it ran, also where no program has run yet", async () => {
    const { process } = globalThis;
    // (a worker in a browser has no process of its own)
    vi.stubGlobal("process", undefined);
    try {
      receiveFromParent("early");
      endParentChannel();
      const r = await runForked(
        [
          "process.on('message', (message) => console.log('message', message));",
          "process.on('disconnect', () => { console.log('disconnect', process.connected); process.exit(4); });",
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe("message early\ndisconnect false\n");
      expect(r.exitCode).toBe(4);
    } finally {
      vi.unstubAllGlobals();
      globalThis.process = process;
    }
  }, 10_000);
});
