import { describe, it, expect, beforeAll, afterEach, afterAll } from "vitest";
import { build as esbuild } from "esbuild";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { createNodeHost } from "../host/node/node-host";
import { resetRuntimeHost, setRuntimeHost } from "../host";
import { Nodepod } from "../sdk/nodepod";

const here = dirname(fileURLToPath(import.meta.url));
const workerEntry = resolve(here, "../threading/process-worker-entry.ts");

// an xterm stand-in that records what the terminal displays
class InputTerminal {
  static last: InputTerminal | null = null;
  readonly writes: string[] = [];
  constructor(_options: unknown) {
    InputTerminal.last = this;
  }
  open(): void {}
  loadAddon(): void {}
  focus(): void {}
  dispose(): void {}
  write(text: string): void {
    this.writes.push(text);
  }
  onData(): { dispose(): void } {
    return { dispose() {} };
  }
  get output(): string {
    return this.writes.join("");
  }
}

async function waitFor(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("node headless host", () => {
  let workerPath = "";
  let tempDir = "";

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "nodepod-headless-"));
    workerPath = join(tempDir, "__worker__.js");
    const result = await esbuild({
      entryPoints: [workerEntry],
      bundle: true,
      format: "iife",
      platform: "browser",
      target: "esnext",
      write: false,
      minify: false,
      legalComments: "none",
      sourcemap: false,
      // Match lib build: worker must not pull host/virtual modules.
      plugins: [
        {
          name: "stub-virtual-process-worker",
          setup(build) {
            build.onResolve({ filter: /^virtual:process-worker-bundle$/ }, () => ({
              path: "virtual:process-worker-bundle",
              namespace: "stub",
            }));
            build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
              contents:
                'export const PROCESS_WORKER_BUNDLE_GZIP_BASE64 = "";',
              loader: "js",
            }));
          },
        },
      ],
    });
    writeFileSync(workerPath, result.outputFiles[0].text, "utf8");
  }, 120_000);

  afterAll(() => {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  afterEach(() => {
    resetRuntimeHost();
  });

  it("boots, runs shell echo via spawn, and serves HTTP over local ingress", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );

    const pod = await Nodepod.boot({
      packageStore: "memory",
      enableSnapshotCache: false,
    });
    expect(pod.isHeadless).toBe(true);

    await pod.fs.writeFile("/hello.txt", "from-fs");
    expect(await pod.fs.readFile("/hello.txt", "utf8")).toBe("from-fs");

    const echo = await pod.spawn("echo", ["hello-headless"]);
    const echoResult = await echo.completion;
    expect(echoResult.exitCode).toBe(0);
    expect(echoResult.stdout).toContain("hello-headless");

    // Register a tiny in-process virtual server via spawn node -e style is heavy;
    // instead exercise request() 503 and local baseUrl from ingress.
    const base = pod.proxy.getBaseUrl();
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const miss = await pod.request(4242, { path: "/nope" });
    expect(miss.statusCode).toBe(503);

    // Fetch against the local ingress (same 503 path)
    const url = `${base}/__virtual__/${pod.instanceId}/4242/nope`;
    const res = await fetch(url);
    expect(res.status).toBe(503);

    await pod.teardown();
    await expect(fetch(url)).rejects.toThrow();
  }, 60_000);

  it("propagates cwd through nested pnpm run scripts", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );

    const pod = await Nodepod.boot({
      workdir: "/workspace",
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        "/workspace/package.json": JSON.stringify({
          name: "cwd-probe",
          version: "1.0.0",
          scripts: {
            "print-cwd": 'node -e "console.log(process.cwd())"',
          },
        }),
      },
    });

    const child = await pod.spawn(
      "sh",
      ["-c", "pnpm run print-cwd"],
      { cwd: "/workspace" },
    );
    const result = await child.completion;
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toMatch(/(?:^|\n)\/workspace$/);
    await pod.teardown();
  }, 60_000);

  it("resolves a relative node script against the spawn's cwd", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );

    const pod = await Nodepod.boot({
      workdir: "/home",
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        "/home/app/main.mjs": "console.log('cwd', process.cwd());\n",
        "/home/app/c.js": "console.log('cjs ran');\n",
      },
    });

    const esm = await (await pod.spawn("node", ["main.mjs"], { cwd: "/home/app" })).completion;
    expect(esm.stderr).toBe("");
    expect(esm.exitCode).toBe(0);
    expect(esm.stdout).toBe("cwd /home/app\n");
    const cjs = await (await pod.spawn("node", ["./c.js"], { cwd: "/home/app" })).completion;
    expect(cjs.exitCode).toBe(0);
    expect(cjs.stdout).toBe("cjs ran\n");
    await pod.teardown();
  }, 60_000);

  it("shares files that are still open, and reads stdin as a file", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );
    const pod = await Nodepod.boot({
      workdir: "/app",
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        // never closed, and gone at once
        "/app/exit.js": "const fs = require('fs'); fs.writeSync(fs.openSync('exit.log', 'w'), 'last words'); process.exit(0);",
        "/app/parent.js": [
          "const fs = require('fs'), { exec, execSync } = require('child_process');",
          "const fd = fs.openSync('shared.log', 'w');",
          "fs.writeSync(fd, 'one');",
          "exec('cat shared.log', (error, stdout) => {",
          "  fs.writeSync(fd, ' two');",
          "  fs.writeSync(1, stdout + '|' + execSync('node read.js') + '\\n');",
          "});",
        ].join("\n"),
        "/app/read.js": "process.stdout.write(require('fs').readFileSync('shared.log'))",
        "/app/sync.js": "console.log(JSON.stringify(require('fs').readFileSync(0, 'utf8')))",
        "/app/async.js": "require('fs').readFile('/dev/stdin', 'utf8', (error, text) => console.log(JSON.stringify(text)))",
        "/app/stream.js": "require('fs').createReadStream(null, { fd: 0 }).on('data', (chunk) => console.log(JSON.stringify(String(chunk))))",
      },
    });
    const run = async (command: string) => {
      const { stdout, stderr } = await (await pod.spawn("sh", ["-c", command])).completion;
      return stdout + stderr;
    };

    expect(await run("node exit.js")).toBe("");
    expect(await pod.fs.readFile("/app/exit.log", "utf8")).toBe("last words");
    expect(await run("node parent.js")).toBe("one|one two\n");
    for (const name of ["sync", "async", "stream"]) {
      expect(await run(`echo hi | node ${name}.js`)).toBe('"hi\\n"\n');
      expect(await run(`node ${name}.js < exit.log`)).toBe('"last words"\n');
    }
    await pod.teardown();
  }, 60_000);

  it("ends stdin with endStdin(), for the process and for a child that inherits it", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );

    // Native Node prints "got a,b" and "ended" for `printf 'a\nb\n' | node read.js`.
    const pod = await Nodepod.boot({
      workdir: "/home",
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        "/home/app/read.js": [
          "let text = '';",
          "process.stdin.setEncoding('utf8');",
          "process.stdin.on('data', (chunk) => (text += chunk));",
          "process.stdin.on('end', () => console.log('got ' + text.trim().split('\\n').join(',') + '\\nended'));",
        ].join("\n"),
      },
    });

    const readAll = async (cmd: string, args: string[], waitMs = 300) => {
      const proc = await pod.spawn(cmd, args, { cwd: "/home/app" });
      await new Promise((r) => setTimeout(r, waitMs));
      proc.write("a\n");
      proc.write("b\n");
      proc.endStdin();
      return Promise.race([
        proc.completion,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${cmd} did not exit after endStdin()`)), 10_000)),
      ]);
    };

    const direct = await readAll("node", ["read.js"]);
    expect(direct.exitCode).toBe(0);
    expect(direct.stdout).toBe("got a,b\nended\n");
    // Through the shell: `node` is a child of `sh` that inherits its stdin.
    const viaShell = await readAll("sh", ["-c", "node read.js"]);
    expect(viaShell.exitCode).toBe(0);
    expect(viaShell.stdout).toBe("got a,b\nended\n");
    // Typed ahead, before the program has started: kept until it reads, as a terminal keeps it.
    const early = await readAll("node", ["read.js"], 0);
    expect(early.stdout).toBe("got a,b\nended\n");
    const earlyViaShell = await readAll("sh", ["-c", "node read.js"], 0);
    expect(earlyViaShell.stdout).toBe("got a,b\nended\n");
    // A launcher on PATH that runs node, as `#!/bin/sh` wrappers do.
    await pod.fs.mkdir("/usr/local/bin", { recursive: true });
    await pod.fs.writeFile("/usr/local/bin/readall", '#!/bin/sh\nnode "/home/app/read.js" "$@"\n');
    const viaLauncher = await readAll("sh", ["-c", "readall"], 0);
    expect(viaLauncher.stdout).toBe("got a,b\nended\n");

    // Input a running child has read is not given again to the next command.
    await pod.fs.writeFile(
      "/home/app/line.js",
      "process.stdin.once('data', (d) => { console.log('line ' + String(d).trim()); process.stdin.pause(); });",
    );
    const twice = await pod.spawn("sh", ["-c", "node line.js; node line.js"], { cwd: "/home/app" });
    let shown = "";
    twice.on("output", (chunk: string) => (shown += chunk));
    const until = async (text: string) => {
      for (const end = Date.now() + 10_000; !shown.includes(text); ) {
        if (Date.now() > end) throw new Error(`never showed ${JSON.stringify(text)}: ${JSON.stringify(shown)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await new Promise((r) => setTimeout(r, 500));
    twice.write("x\n");
    await until("line x\n");
    await new Promise((r) => setTimeout(r, 500));
    twice.write("y\n");
    expect((await twice.completion).stdout).toBe("line x\nline y\n");

    // Typed-ahead input is bounded, as a terminal's typeahead buffer is: while `sh` runs `sleep`,
    // nothing reads, and the next reader gets only the newest whole writes, at most 4096 characters.
    await pod.fs.writeFile(
      "/home/app/count.js",
      [
        "let text = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => (text += chunk));",
        "process.stdin.on('end', () => { const lines = text.split('\\n').filter(Boolean); console.log(text.length, lines[0], lines[lines.length - 1]); });",
      ].join("\n"),
    );
    const held = await pod.spawn("sh", ["-c", "sleep 1; node count.js"], { cwd: "/home/app" });
    await new Promise((r) => setTimeout(r, 300));
    // 1000 writes of 10 characters each: "key-00000\n" ... "key-00999\n"
    for (let i = 0; i < 1000; i++) held.write(`key-${String(i).padStart(5, "0")}\n`);
    held.endStdin();
    const bounded = await Promise.race([
      held.completion,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("count.js did not exit")), 10_000)),
    ]);
    expect(bounded.exitCode).toBe(0);
    // 409 whole writes fit in 4096 characters: keys 591 to 999
    expect(bounded.stdout).toBe("4090 key-00591 key-00999\n");
    await pod.teardown();
  }, 60_000);

  it("preserves compiled WASM memory requirements through workerData and return messages", async () => {
    setRuntimeHost(createNodeHost({ workerPath }));
    // env.memory: shared, 32-page minimum, 65536-page maximum.
    const bytes = [0,97,115,109,1,0,0,0,2,18,1,3,101,110,118,6,109,101,109,111,114,121,2,3,32,128,128,4];
    const receiver = `
      const {parentPort,workerData}=require('worker_threads');
      const memory=new WebAssembly.Memory({initial:4096,maximum:65536,shared:true});
      new WebAssembly.Instance(workerData.module,{env:{memory}});
      parentPort.postMessage({capacity:memory.buffer.byteLength,module:workerData.module});
    `;
    const pod = await Nodepod.boot({
      workdir: "/app", packageStore: "memory", enableSnapshotCache: false,
      files: { "/app/main.js": `
        const {Worker}=require('worker_threads');
        const module=new WebAssembly.Module(new Uint8Array(${JSON.stringify(bytes)}));
        const worker=new Worker(${JSON.stringify(receiver)},{eval:true,workerData:{module}});
        worker.on('message',result=>{
          const memory=new WebAssembly.Memory({initial:4096,maximum:65536,shared:true});
          new WebAssembly.Instance(result.module,{env:{memory}});
          console.log(JSON.stringify([result.capacity,memory.buffer.byteLength]));
          worker.terminate();
        });
      ` },
    });
    try {
      const result = await (await pod.spawn("node", ["main.js"], { cwd: "/app" })).completion;
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout.trim())).toEqual([2 * 1024 * 1024, 2 * 1024 * 1024]);
    } finally {
      await pod.teardown();
    }
  }, 60_000);

  it("round-trips fork IPC in JSON and advanced modes and forwards execArgv conditions", async () => {
    setRuntimeHost(createNodeHost({ workerPath }));
    const pod = await Nodepod.boot({
      workdir: "/app", packageStore: "memory", enableSnapshotCache: false,
      files: {
        "/app/node_modules/condition-probe/package.json": JSON.stringify({ exports: { custom: "./custom.js", default: "./default.js" } }),
        "/app/node_modules/condition-probe/custom.js": "module.exports='custom';",
        "/app/node_modules/condition-probe/default.js": "module.exports='default';",
        "/app/child.js": `
          process.on('message', message=>{
            process.send({message, callback:()=>{}, condition:require('condition-probe'), execArgv:process.execArgv});
          });
        `,
        "/app/advanced.js": `process.on('message',message=>process.send(message));`,
        "/app/main.js": `
          const {fork}=require('child_process');
          const json=fork('./child.js',[],{execArgv:['--conditions=custom']});
          json.on('message', result=>{
            console.log('json',JSON.stringify(result)); json.kill();
            const advanced=fork('./advanced.js',[],{serialization:'advanced'});
            advanced.on('message', result=>{
              console.log('advanced',result.self===result,result.map.get('answer')===42n,result.date instanceof Date);
              advanced.kill();
            });
            const rich={map:new Map([['answer',42n]]),date:new Date(123)};rich.self=rich;
            advanced.send(rich);
          });
          json.send({callback:()=>{},date:new Date(123),absent:undefined,list:[undefined,NaN]});
        `,
      },
    });
    try {
      const process = await pod.spawn("node", ["main.js"], { cwd: "/app" });
      const chunks: string[] = [];
      process.on("output", chunk=>chunks.push(chunk));
      process.on("error", chunk=>chunks.push(chunk));
      let timer: ReturnType<typeof setTimeout>;
      const result = await Promise.race([process.completion, new Promise<never>((_, reject)=>{timer=setTimeout(()=>reject(new Error(chunks.join(""))), 10_000);})]).finally(()=>clearTimeout(timer));
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const lines = result.stdout.trim().split("\n");
      expect(JSON.parse(lines[0].slice(5))).toEqual({
        message: { date: "1970-01-01T00:00:00.123Z", list: [null, null] },
        condition: "custom", execArgv: ["--conditions=custom"],
      });
      expect(lines[1]).toBe("advanced true true true");
    } finally {
      await pod.teardown();
    }
  }, 60_000);

  it("disconnects idle fork IPC on parent exit and preserves the child's subsequent work", async () => {
    setRuntimeHost(createNodeHost({ workerPath }));
    const pod = await Nodepod.boot({
      workdir: "/app", packageStore: "memory", enableSnapshotCache: false,
      files: {
        "/app/parent.js": `
          const child=require('child_process').fork('./child.js');
          child.on('message',()=>{ child.unref(); console.log('parent done'); });
        `,
        "/app/child.js": `
          process.on('message',()=>{});
          process.on('disconnect',()=>{
            console.log('disconnected',process.connected);
            setTimeout(()=>console.log('child work survived'),20);
          });
          process.send('ready');
        `,
      },
    });
    try {
      const child = await pod.spawn("node", ["parent.js"], { cwd: "/app" });
      const chunks: string[] = [];
      child.on("output", chunk=>chunks.push(chunk));
      let timer: ReturnType<typeof setTimeout>;
      const result = await Promise.race([child.completion, new Promise<never>((_, reject)=>{timer=setTimeout(()=>reject(new Error(chunks.join(""))), 5000);})]).finally(()=>clearTimeout(timer));
      expect(result.exitCode).toBe(0);
      expect(chunks.join("")).toContain("parent done\n");
      expect(chunks.join("")).toContain("disconnected false\n");
      expect(chunks.join("")).toContain("child work survived\n");
    } finally { await pod.teardown(); }
  }, 15_000);

  it("ends a forked child's stdout and stderr when it exits, as Vitest 5's pool waits for", async () => {
    setRuntimeHost(createNodeHost({ workerPath }));
    const pod = await Nodepod.boot({
      workdir: "/app", packageStore: "memory", enableSnapshotCache: false,
      files: {
        "/app/child.js": `
          console.log('out'); console.error('err');
          process.on('message', ()=>{});
          process.send('ready');
        `,
        "/app/exits.js": "console.log('bye');",
        // Mirrors ForksPoolWorker.stop(): kill, await 'exit', then await 'end' or 'close' on each stream.
        "/app/main.js": `
          const {fork}=require('child_process');
          const flushed=(s)=>s.readableEnded||s.destroyed?Promise.resolve():new Promise(r=>{s.once('end',r);s.once('close',r);});
          const exited=(c)=>new Promise(r=>c.exitCode!=null?r():c.once('exit',r));
          (async()=>{
            const killed=fork('./child.js',[],{stdio:'pipe',serialization:'advanced'});
            let out='';
            killed.stdout.on('data',d=>out+=d);
            await new Promise(r=>killed.once('message',r));
            killed.kill();
            await exited(killed);
            await flushed(killed.stdout); await flushed(killed.stderr);
            console.log('killed flushed', JSON.stringify(out.trim()), killed.stdout.readableEnded, killed.stderr.readableEnded);
            const done=fork('./exits.js',[],{stdio:'pipe'});
            done.stdout.resume(); done.stderr.resume();
            await exited(done);
            await flushed(done.stdout); await flushed(done.stderr);
            console.log('exited flushed');
          })();
        `,
      },
    });
    try {
      const proc = await pod.spawn("node", ["main.js"], { cwd: "/app" });
      const chunks: string[] = [];
      proc.on("output", chunk=>chunks.push(chunk));
      let timer: ReturnType<typeof setTimeout>;
      const result = await Promise.race([proc.completion, new Promise<never>((_, reject)=>{timer=setTimeout(()=>reject(new Error("timed out: " + chunks.join(""))), 10_000);})]).finally(()=>clearTimeout(timer));
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('killed flushed "out" true true\n');
      expect(result.stdout).toContain("exited flushed\n");
    } finally { await pod.teardown(); }
  }, 30_000);

  it("keeps active-server URLs byte-for-byte unchanged in spawn output", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );

    const stdout = "Local: http://localhost:5173/\n";
    const stderr = "HMR: ws://localhost:5173/socket\n";
    const pod = await Nodepod.boot({
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        "/url-output.js": `
          const http = require("http");
          const server = http.createServer((_req, res) => res.end("ok"));
          server.listen(5173, "127.0.0.1", () => {
            setTimeout(() => {
              process.stdout.write(${JSON.stringify(stdout)});
              process.stderr.write(${JSON.stringify(stderr)});
              server.close();
            }, 20);
          });
        `,
      },
    });

    const child = await pod.spawn("node", ["/url-output.js"]);
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    child.on("output", (chunk) => stdoutChunks.push(chunk));
    child.on("error", (chunk) => stderrChunks.push(chunk));

    const result = await child.completion;
    expect(result).toEqual({ stdout, stderr, exitCode: 0 });
    expect(stdoutChunks.join("")).toBe(stdout);
    expect(stderrChunks.join("")).toBe(stderr);
    expect(pod.port(5173)).toBeNull();
    await pod.teardown();
  }, 60_000);
  it("keeps a terminal's shell, and its variables, through Ctrl-C", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );
    const pod = await Nodepod.boot({
      packageStore: "memory",
      enableSnapshotCache: false,
      files: { "/spin.js": "console.log('spinning'); setInterval(() => {}, 1000);" },
    });
    const terminal = pod.createTerminal({ Terminal: InputTerminal, autoPrompt: false });
    terminal.attach({} as HTMLElement);
    const term = terminal as any; // typing a line runs _executeCommand
    const display = InputTerminal.last!;

    await term._executeCommand("NAME=kept");
    const spinning = term._executeCommand("node /spin.js");
    await waitFor(() => display.output.includes("spinning"));
    term._handleInput("\x03");
    await spinning;
    await delay(500); // a user typing the next line

    // bash prints "name=kept": Ctrl-C ends the foreground job, not the shell
    await term._executeCommand("echo name=$NAME");
    await waitFor(() => /name=\w*/.test(display.output.split("spinning")[1] ?? ""));
    expect(display.output).toContain("name=kept");
    await pod.teardown();
  }, 60_000);

  it("reports a killed server's port closed once, and the port works for the next server", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );

    const pod = await Nodepod.boot({
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        "/serve.js": `
          const http = require("http");
          http.createServer((_req, res) => res.end(process.argv[2])).listen(4311, () => console.log("listening"));
        `,
      },
    });
    const closed: number[] = [];
    (pod as unknown as { _processManager: { on(e: string, fn: (pid: number, port: number) => void): void } })
      ._processManager.on("server-close", (_pid, port) => closed.push(port));
    const listening = (proc: Awaited<ReturnType<typeof pod.spawn>>) =>
      new Promise<void>((resolve) => proc.on("output", (chunk) => { if (chunk.includes("listening")) resolve(); }));

    const first = await pod.spawn("node", ["/serve.js", "first"]);
    await listening(first);
    first.kill();
    await first.completion;
    // the worker's own server-close may still be on its way: let it arrive
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(closed).toEqual([4311]);

    const second = await pod.spawn("node", ["/serve.js", "second"]);
    await listening(second);
    expect(new TextDecoder().decode((await pod.request(4311, { path: "/" })).body)).toBe("second");
    second.kill();
    await second.completion;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(closed).toEqual([4311, 4311]);
    await pod.teardown();
  }, 60_000);

  it("pipes input into node and keeps captured output off the terminal", async () => {
    setRuntimeHost(createNodeHost({ workerPath }));
    const pod = await Nodepod.boot({
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        "/upper.js": "let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => console.log(s.trim().toUpperCase()));",
        "/both.js": "console.log('out'); console.error('err');",
      },
    });
    const run = async (line: string) => {
      const proc = await pod.spawn("bash", ["-c", line]);
      let streamed = "";
      proc.on("output", (chunk) => (streamed += chunk));
      proc.on("error", (chunk) => (streamed += chunk));
      const result = await proc.completion;
      return { ...result, streamed };
    };

    const piped = await run("echo hi | node /upper.js");
    expect(piped.exitCode).toBe(0);
    expect(piped.stdout).toBe("HI\n");

    const redirected = await run("node /both.js > /out.txt 2>/dev/null; cat /out.txt");
    expect(redirected.stdout).toBe("out\n");
    expect(redirected.streamed).not.toContain("err");
    expect(redirected.streamed.match(/out/g)).toHaveLength(1);

    const counted = await run("node /both.js 2>&1 | wc -l");
    expect(counted.stdout.trim()).toBe("2");
    await pod.teardown();
  }, 60_000);

  it("runs `cmd &` as a background job in a terminal, as bash does", async () => {
    setRuntimeHost(
      createNodeHost({
        workerPath,
        httpHost: "127.0.0.1",
        httpPort: 0,
      }),
    );
    const pod = await Nodepod.boot({
      packageStore: "memory",
      enableSnapshotCache: false,
      files: {
        "/server.js": `
          require("http")
            .createServer((_req, res) => res.end("up"))
            .listen(4100, () => console.log("listening"));
        `,
        "/spin.js": "console.log('spinning'); setInterval(() => {}, 1000);",
        "/once.js": "console.log('once-output');",
      },
    });
    const terminal = pod.createTerminal({ Terminal: InputTerminal, autoPrompt: false });
    terminal.attach({} as HTMLElement);
    const term = terminal as any; // typing a line runs _executeCommand
    const display = InputTerminal.last!;
    const prompt = (line: Promise<void>) =>
      Promise.race([line.then(() => "prompt"), delay(5_000).then(() => "held")]);

    // the prompt returns while the server runs
    expect(await prompt(term._executeCommand("node /server.js &"))).toBe("prompt");
    await waitFor(() => display.output.includes("listening"));
    expect((await pod.request(4100, { path: "/" })).statusCode).toBe(200);

    // Ctrl-C ends the foreground job only
    const spinning = term._executeCommand("node /spin.js");
    await waitFor(() => display.output.includes("spinning"));
    term._handleInput("\x03");
    await spinning;
    await delay(500);
    expect((await pod.request(4100, { path: "/" })).statusCode).toBe(200);

    // a job's output is printed once, as it is written, not again when it ends
    expect(await prompt(term._executeCommand("node /once.js &"))).toBe("prompt");
    await waitFor(() => display.output.includes("once-output"));
    await delay(500);
    expect(display.output.split("once-output").length - 1).toBe(1);
    await pod.teardown();
  }, 60_000);
});
