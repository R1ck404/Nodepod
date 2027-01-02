// `node -e` must resolve relative specifiers from the cwd (node's [eval]
// module semantics). The top-level-await liveness fix lives in the browser
// probes (see WIP-STATUS.md); it cannot be reproduced under vitest/Node.

import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { initShellExec, shellExec } from "../polyfills/child_process";
import type { ShellContext } from "../shell/shell-types";

function setup(files: Record<string, string>, cwd = "/workspace") {
  const vol = new MemoryVolume();
  vol.mkdirSync(cwd, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const dir = path.substring(0, path.lastIndexOf("/")) || "/";
    if (dir !== "/") vol.mkdirSync(dir, { recursive: true });
    vol.writeFileSync(path, content);
  }
  initShellExec(vol, { cwd });
  const ctx: ShellContext = {
    cwd,
    env: { HOME: "/home", PATH: "/usr/bin", PWD: cwd },
    volume: vol,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  };
  return { vol, ctx };
}

function run(cmd: string) {
  return new Promise<{ error: Error | null; stdout: string; stderr: string }>((resolve) => {
    shellExec(cmd, {}, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
}

describe("errors in the first callbacks of a program", () => {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  afterEach(() => vi.unstubAllGlobals());

  // (as in a worker of a browser, where the program's errors become events)
  function asInWorker(): void {
    const at = (type: string) => listeners.get(type) ?? listeners.set(type, new Set()).get(type)!;
    vi.stubGlobal("addEventListener", (type: string, listener: () => void) => at(type).add(listener));
    vi.stubGlobal("removeEventListener", (type: string, listener: () => void) => at(type).delete(listener));
    vi.stubGlobal("raise", (error: Error) => {
      for (const listener of [...at("error")]) listener({ error, preventDefault() {} });
    });
  }

  it("end it with code 1", async () => {
    asInWorker();
    setup({});
    const r = await run(
      `node -e "process.on('exit', (code) => console.log('exit', code)); Promise.resolve().then(() => raise(new Error('boom')))"`,
    );
    expect(r.stdout).toBe("exit 1\n");
    expect(r.stderr).toContain("Error: boom");
    expect((r.error as { code?: number } | null)?.code).toBe(1);
    expect(listeners.get("error")!.size).toBe(0);
  });

  it("go to 'uncaughtException'", async () => {
    asInWorker();
    setup({});
    const r = await run(
      `node -e "process.on('uncaughtException', (e) => console.log('caught', e.message)); Promise.resolve().then(() => raise(new Error('boom')))"`,
    );
    expect([r.stdout, r.stderr, r.error]).toEqual(["caught boom\n", "", null]);
  });
});

describe("node -e resolution", () => {
  it("resolves dynamic import() relative to the cwd", async () => {
    setup({ "/workspace/probe.mjs": "export const marker = 'probe-ok';\n" });
    const r = await run(`cd /workspace && node -e "import('./probe.mjs').then(m => console.log(m.marker))"`);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("probe-ok\n");
    expect(r.error).toBeNull();
  });

  it("resolves require() relative to the cwd", async () => {
    setup({ "/workspace/lib/thing.js": "module.exports = { marker: 'req-ok' };\n" });
    const r = await run(`cd /workspace && node -e "console.log(require('./lib/thing').marker)"`);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("req-ok\n");
  });

  it("still reports a missing relative module against the cwd, not /", async () => {
    setup({});
    const r = await run(`cd /workspace && node -e "require('./nope')"`);
    expect(r.stderr).toContain("Cannot find module './nope' from '/workspace'");
  });

  it("gives the code the built-in modules by their names", async () => {
    setup({});
    const own = await run(
      `node -e "fs.writeFileSync('/a.txt', path.basename('/x/y')); console.log(fs.readFileSync('/a.txt', 'utf8'), typeof crypto.randomBytes, typeof notThere)"`,
    );
    expect([own.stdout, own.stderr]).toEqual(["y function undefined\n", ""]);
    const printed = await run(`node -p "os.EOL.length + 1"`);
    expect([printed.stdout, printed.stderr]).toEqual(["2\n", ""]);
    // its own variables come first
    const named = await run(`node -e "const fs = 1; var path = 2; url = 3; console.log(fs, path, url, this === exports)"`);
    expect([named.stdout, named.stderr]).toEqual(["1 2 3 true\n", ""]);
    const strict = await run(`node -e "'use strict'; const { join } = path; console.log(join('a', 'b'))"`);
    expect([strict.stdout, strict.stderr]).toEqual(["a/b\n", ""]);
  });

  it("leaves no eval scratch file behind", async () => {
    const { vol } = setup({});
    await run(`cd /workspace && node -e "console.log(1)"`);
    expect(vol.readdirSync("/").filter((n) => n.startsWith("<eval-"))).toEqual([]);
  });
});
