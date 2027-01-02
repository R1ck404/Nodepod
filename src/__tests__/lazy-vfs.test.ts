// Plan 011: lean spawn snapshots + lazy VFS hydration

import { describe, it, expect, beforeEach, vi } from "vitest";
import { MemoryVolume } from "../memory-volume";
import type { VolumeMissHandler } from "../memory-volume";
import { VFSBridge } from "../threading/vfs-bridge";

function makeMainVolume(): MemoryVolume {
  const vol = new MemoryVolume();
  vol.mkdirSync("/project/node_modules/lodash", { recursive: true });
  vol.writeFileSync("/project/node_modules/lodash/package.json", '{"name":"lodash","main":"index.js"}');
  vol.writeFileSync("/project/node_modules/lodash/index.js", "module.exports = 42;");
  vol.writeFileSync("/project/index.js", "require('lodash')");
  vol.writeFileSync("/project/package.json", '{"name":"app"}');
  return vol;
}

// miss handler backed by another volume, mimicking the main-thread proxy
function volumeBackedHandler(main: MemoryVolume): VolumeMissHandler & {
  calls: { stat: string[]; readFile: string[]; readdir: string[] };
} {
  const calls = { stat: [] as string[], readFile: [] as string[], readdir: [] as string[] };
  return {
    calls,
    stat(path) {
      calls.stat.push(path);
      try {
        const st = main.statSync(path);
        return { isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size };
      } catch {
        return null;
      }
    },
    readFile(path) {
      calls.readFile.push(path);
      try {
        return main.readFileSync(path);
      } catch {
        return null;
      }
    },
    readdir(path) {
      calls.readdir.push(path);
      try {
        // like the real bridge: lstat, links reported with their target
        return main.readdirSync(path).map((name) => {
          const child = path === "/" ? `/${name}` : `${path}/${name}`;
          const st = main.lstatSync(child);
          if (st.isSymbolicLink()) {
            return { name, isDirectory: false, isSymlink: true, target: main.readlinkSync(child) };
          }
          return { name, isDirectory: st.isDirectory() };
        });
      } catch {
        return null;
      }
    },
  };
}

describe("VFSBridge.createSnapshot lean mode", () => {
  it("excludes contents of excluded dir names but keeps the dir entry", () => {
    const main = makeMainVolume();
    const bridge = new VFSBridge(main);
    const snap = bridge.createSnapshot({ excludeDirNames: ["node_modules"] });

    const paths = snap.manifest.map((e) => e.path);
    expect(paths).toContain("/project/index.js");
    expect(paths).toContain("/project/node_modules");
    expect(paths).not.toContain("/project/node_modules/lodash/index.js");
    expect(snap.lazyDirNames).toEqual(["node_modules"]);

    const nmEntry = snap.manifest.find((e) => e.path === "/project/node_modules")!;
    expect(nmEntry.isDirectory).toBe(true);
  });

  it("default createSnapshot() is unchanged (full, no lazyDirNames)", () => {
    const main = makeMainVolume();
    const bridge = new VFSBridge(main);
    const snap = bridge.createSnapshot();
    const paths = snap.manifest.map((e) => e.path);
    expect(paths).toContain("/project/node_modules/lodash/index.js");
    expect(snap.lazyDirNames).toBeUndefined();
  });

  it("lean snapshot restores in a worker volume with node_modules dir present but empty", () => {
    const main = makeMainVolume();
    const bridge = new VFSBridge(main);
    const snap = bridge.createSnapshot({ excludeDirNames: ["node_modules"] });
    const worker = MemoryVolume.fromBinarySnapshot(snap);

    expect(worker.existsSync("/project/index.js")).toBe(true);
    expect(worker.existsSync("/project/node_modules")).toBe(true);
    expect(worker.readdirSync("/project/node_modules")).toEqual([]);
  });

  it("keeps files intact across chunk boundaries", () => {
    const main = new MemoryVolume();
    main.writeFileSync("/large.bin", new Uint8Array(5 * 1024 * 1024).fill(7));
    main.writeFileSync("/small.bin", new Uint8Array(1024).fill(9));
    const chunks = new VFSBridge(main).createChunkedSnapshots();

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      for (const entry of chunk.manifest) {
        expect(entry.offset + entry.length).toBeLessThanOrEqual(chunk.data.byteLength);
      }
    }
    const large = chunks.flatMap(chunk =>
      chunk.manifest.map(entry => ({ chunk, entry })),
    ).find(({ entry }) => entry.path === "/large.bin")!;
    expect(large.entry.length).toBe(5 * 1024 * 1024);
    expect(new Uint8Array(large.chunk.data)[large.entry.offset]).toBe(7);
  });
});

describe("MemoryVolume lazy hydration", () => {
  let main: MemoryVolume;
  let worker: MemoryVolume;
  let handler: ReturnType<typeof volumeBackedHandler>;

  beforeEach(() => {
    main = makeMainVolume();
    const snap = new VFSBridge(main).createSnapshot({ excludeDirNames: ["node_modules"] });
    worker = MemoryVolume.fromBinarySnapshot(snap);
    handler = volumeBackedHandler(main);
    worker.setMissHandler(handler, snap.lazyDirNames!);
  });

  it("readFileSync hydrates a missing file under node_modules", () => {
    const content = worker.readFileSync("/project/node_modules/lodash/index.js", "utf8");
    expect(content).toBe("module.exports = 42;");
    // second read is served locally
    const before = handler.calls.readFile.length;
    worker.readFileSync("/project/node_modules/lodash/index.js", "utf8");
    expect(handler.calls.readFile.length).toBe(before);
  });

  it("existsSync and statSync hydrate missing paths", () => {
    expect(worker.existsSync("/project/node_modules/lodash/package.json")).toBe(true);
    const st = worker.statSync("/project/node_modules/lodash/index.js");
    expect(st.isFile()).toBe(true);
    expect(st.size).toBe("module.exports = 42;".length);
  });

  it("negative results are answered locally after one listing", () => {
    const calls = () =>
      handler.calls.stat.length + handler.calls.readFile.length + handler.calls.readdir.length;
    expect(worker.existsSync("/project/node_modules/nope/index.js")).toBe(false);
    const afterFirst = calls();
    expect(afterFirst).toBe(1); // one listing of /project/node_modules
    expect(worker.existsSync("/project/node_modules/nope/index.js")).toBe(false);
    expect(worker.existsSync("/project/node_modules/nope/index.ts")).toBe(false);
    expect(worker.existsSync("/project/node_modules/other")).toBe(false);
    expect(calls()).toBe(afterFirst);
  });

  it("resolution probes in one package directory cost one listing", () => {
    const probes = ["index", "index.js", "index.mjs", "index.cjs", "index.json", "package.json"];
    const found = probes.filter((p) => worker.existsSync(`/project/node_modules/lodash/${p}`));
    expect(found).toEqual(["index.js", "package.json"]);
    expect(handler.calls.readdir).toEqual(["/project/node_modules", "/project/node_modules/lodash"]);
    expect(handler.calls.stat).toEqual([]);
    expect(handler.calls.readFile).toEqual([]);
  });

  it("a package extracted locally and renamed into node_modules needs no listings", () => {
    worker.mkdirSync("/.stage/pkg/lib", { recursive: true });
    worker.writeFileSync("/.stage/pkg/package.json", '{"name":"pkg"}');
    worker.writeFileSync("/.stage/pkg/lib/index.js", "module.exports = 1");
    worker.renameSync("/.stage/pkg", "/project/node_modules/pkg");
    const before = handler.calls.readdir.length + handler.calls.stat.length;
    expect(worker.readdirSync("/project/node_modules/pkg").sort()).toEqual(["lib", "package.json"]);
    expect(worker.readdirSync("/project/node_modules/pkg/lib")).toEqual(["index.js"]);
    expect(worker.existsSync("/project/node_modules/pkg/lib/missing.js")).toBe(false);
    expect(handler.calls.readdir.length + handler.calls.stat.length).toBe(before);
  });

  it("a local write doesn't force its listed parent to be listed again", () => {
    expect(worker.existsSync("/project/node_modules/nope")).toBe(false); // lists node_modules
    worker.writeFileSync("/project/node_modules/local.txt", "x");
    const before = handler.calls.readdir.length;
    expect(worker.existsSync("/project/node_modules/nope2")).toBe(false);
    expect(handler.calls.readdir.length).toBe(before);
  });

  it("a directory created locally still merges its unhydrated remote children", () => {
    worker.mkdirSync("/project/node_modules/lodash", { recursive: true });
    worker.writeFileSync("/project/node_modules/lodash/extra.js", "local");
    expect(worker.readFileSync("/project/node_modules/lodash/index.js", "utf8")).toBe("module.exports = 42;");
    expect(worker.readdirSync("/project/node_modules/lodash").sort()).toEqual(["extra.js", "index.js", "package.json"]);
  });

  it("probes for node_modules inside shipped directories never reach the handler", () => {
    expect(worker.existsSync("/project/src/node_modules/lodash")).toBe(false);
    expect(worker.existsSync("/project/node_modules/lodash/node_modules/x")).toBe(false);
    expect(handler.calls.stat).toEqual([]);
  });

  it("misses outside lazy dirs never consult the handler", () => {
    expect(worker.existsSync("/project/missing.txt")).toBe(false);
    expect(handler.calls.stat).toEqual([]);
    expect(() => worker.readFileSync("/project/missing.txt")).toThrow(/ENOENT/);
    expect(handler.calls.readFile).toEqual([]);
  });

  it("readdirSync lists lazily and stat on stubs fetches size without content", () => {
    expect(worker.readdirSync("/project/node_modules")).toEqual(["lodash"]);
    const names = worker.readdirSync("/project/node_modules/lodash").sort();
    expect(names).toEqual(["index.js", "package.json"]);

    // stat a stub: sizes come over the proxy, content is NOT fetched
    const st = worker.statSync("/project/node_modules/lodash/index.js");
    expect(st.size).toBe("module.exports = 42;".length);
    expect(handler.calls.readFile).toEqual([]);

    // reading then pulls content exactly once
    expect(worker.readFileSync("/project/node_modules/lodash/index.js", "utf8")).toBe(
      "module.exports = 42;",
    );
    expect(handler.calls.readFile).toEqual(["/project/node_modules/lodash/index.js"]);
  });

  it("readdir listing happens once per directory", () => {
    worker.readdirSync("/project/node_modules/lodash");
    worker.readdirSync("/project/node_modules/lodash");
    const listCalls = handler.calls.readdir.filter((p) => p.endsWith("lodash"));
    expect(listCalls.length).toBe(1);
  });

  it("local writes win over lazy listings", () => {
    worker.writeFileSync("/project/node_modules/lodash/local.js", "local");
    const names = worker.readdirSync("/project/node_modules/lodash");
    expect(names).toContain("local.js");
    expect(worker.readFileSync("/project/node_modules/lodash/local.js", "utf8")).toBe("local");
  });

  it("appendFileSync to a lazy stub hydrates before appending", () => {
    worker.readdirSync("/project/node_modules/lodash"); // create stubs
    worker.appendFileSync("/project/node_modules/lodash/index.js", "\n// more");
    expect(worker.readFileSync("/project/node_modules/lodash/index.js", "utf8")).toBe(
      "module.exports = 42;\n// more",
    );
  });

  it("renameSync hydrates the moved subtree so content survives the move", () => {
    worker.renameSync("/project/node_modules/lodash", "/project/lodash-moved");
    expect(worker.readFileSync("/project/lodash-moved/index.js", "utf8")).toBe(
      "module.exports = 42;",
    );
  });

  it("setMissHandler(null) removes the fallback", () => {
    worker.setMissHandler(null);
    expect(worker.existsSync("/project/node_modules/lodash/index.js")).toBe(false);
  });

  it("hydration does not fire watch events", () => {
    const cb = vi.fn();
    worker.watch("/", { recursive: true }, cb);
    worker.readFileSync("/project/node_modules/lodash/index.js");
    expect(cb).not.toHaveBeenCalled();
  });

  it("evicts least-recently-used lazy bytes and transparently reloads them", () => {
    const source = new MemoryVolume();
    source.mkdirSync("/node_modules/pkg", { recursive: true });
    source.writeFileSync("/node_modules/pkg/a.bin", new Uint8Array([1, 2, 3, 4, 5]));
    source.writeFileSync("/node_modules/pkg/b.bin", new Uint8Array([6, 7, 8, 9, 10]));
    const snap = new VFSBridge(source).createSnapshot({ excludeDirNames: ["node_modules"] });
    const bounded = new MemoryVolume(null, 6);
    bounded.mkdirSync("/node_modules", { recursive: true });
    const boundedHandler = volumeBackedHandler(source);
    bounded.setMissHandler(boundedHandler, snap.lazyDirNames!);

    expect([...bounded.readFileSync("/node_modules/pkg/a.bin")]).toEqual([1, 2, 3, 4, 5]);
    expect([...bounded.readFileSync("/node_modules/pkg/b.bin")]).toEqual([6, 7, 8, 9, 10]);
    expect(bounded.getStats().lazyResidentBytes).toBe(5);

    const before = boundedHandler.calls.readFile.length;
    expect([...bounded.readFileSync("/node_modules/pkg/a.bin")]).toEqual([1, 2, 3, 4, 5]);
    expect(boundedHandler.calls.readFile.length).toBe(before + 1);
  });

  it("evicts all hardlink paths together so sibling reads rehydrate", () => {
    const source = new MemoryVolume();
    source.mkdirSync("/node_modules/pkg", { recursive: true });
    source.writeFileSync("/node_modules/pkg/a.bin", new Uint8Array([1, 2, 3, 4, 5]));
    source.linkSync("/node_modules/pkg/a.bin", "/node_modules/pkg/a-link.bin");
    source.writeFileSync("/node_modules/pkg/b.bin", new Uint8Array([6, 7, 8, 9, 10]));
    const snap = new VFSBridge(source).createSnapshot({ excludeDirNames: ["node_modules"] });
    const bounded = new MemoryVolume(null, 6);
    bounded.mkdirSync("/node_modules", { recursive: true });
    const boundedHandler = volumeBackedHandler(source);
    bounded.setMissHandler(boundedHandler, snap.lazyDirNames!);

    expect([...bounded.readFileSync("/node_modules/pkg/a.bin")]).toEqual([1, 2, 3, 4, 5]);
    // the directory listing already knows a-link.bin as its own stub;
    // replace it with a local hardlink sharing a.bin's inode
    bounded.unlinkSync("/node_modules/pkg/a-link.bin");
    bounded.linkSync("/node_modules/pkg/a.bin", "/node_modules/pkg/a-link.bin");
    expect([...bounded.readFileSync("/node_modules/pkg/b.bin")]).toEqual([6, 7, 8, 9, 10]);
    // a.bin was evicted; hardlink sibling must rehydrate, not return empty
    expect([...bounded.readFileSync("/node_modules/pkg/a-link.bin")]).toEqual([1, 2, 3, 4, 5]);
  });

  it("failed hydrate keeps stub lazy so a later read can retry", () => {
    const source = new MemoryVolume();
    source.mkdirSync("/node_modules/pkg", { recursive: true });
    source.writeFileSync("/node_modules/pkg/flaky.js", "ok");
    const snap = new VFSBridge(source).createSnapshot({ excludeDirNames: ["node_modules"] });
    const workerVol = new MemoryVolume();
    workerVol.mkdirSync("/node_modules", { recursive: true });
    let failOnce = true;
    const handler = volumeBackedHandler(source);
    const origRead = handler.readFile.bind(handler);
    handler.readFile = (p: string) => {
      if (failOnce && p.endsWith("flaky.js")) {
        failOnce = false;
        throw new Error("transient");
      }
      return origRead(p);
    };
    workerVol.setMissHandler(handler, snap.lazyDirNames!);
    workerVol.readdirSync("/node_modules/pkg");
    expect(() => workerVol.readFileSync("/node_modules/pkg/flaky.js")).toThrow();
    expect(workerVol.readFileSync("/node_modules/pkg/flaky.js", "utf8")).toBe("ok");
  });

  it("markLazyInvalidated drops the local copy and re-pulls fresh content, even outside lazy dirs", () => {
    // /project/index.js is outside node_modules and fully local
    expect(worker.readFileSync("/project/index.js", "utf8")).toBe("require('lodash')");

    // main updates the file and broadcasts an invalidation instead of bytes
    main.writeFileSync("/project/index.js", "updated content");
    worker.markLazyInvalidated("/project/index.js");

    expect(worker.readFileSync("/project/index.js", "utf8")).toBe("updated content");
  });

  it("markLazyInvalidated of a new file outside lazy dirs lists it in readdir before anything reads it", () => {
    // another process wrote a large file, which main announces without its bytes
    const big = new Uint8Array(64 * 1024).fill(7);
    main.writeFileSync("/project/big.bin", big);
    worker.markLazyInvalidated("/project/big.bin");

    expect(worker.readdirSync("/project")).toContain("big.bin");
    expect(worker.statSync("/project/big.bin").size).toBe(big.byteLength);
    expect(worker.readFileSync("/project/big.bin")).toEqual(big);
  });

  it("markLazyInvalidated clears a previous negative cache entry", () => {
    expect(worker.existsSync("/project/node_modules/late-pkg")).toBe(false);
    // package appears on main afterwards
    main.mkdirSync("/project/node_modules/late-pkg", { recursive: true });
    main.writeFileSync("/project/node_modules/late-pkg/index.js", "hi");
    worker.markLazyInvalidated("/project/node_modules/late-pkg");
    expect(worker.existsSync("/project/node_modules/late-pkg")).toBe(true);
  });

  it("quietly tells watchers of changes later, in order", () => {
    const heard: string[] = [];
    worker.onGlobalChange((path, event) => heard.push(`${event} ${path}`));
    main.writeFileSync("/project/index.js", "updated");
    main.writeFileSync("/project/new.js", "new");
    const tell = worker.quietly(() => {
      worker.markLazyInvalidated("/project/index.js", { notify: true });
      worker.markLazyInvalidated("/project/new.js", { notify: true });
      worker.mkdirSync("/project/dir");
    });
    expect(heard).toEqual([]);
    expect(worker.readFileSync("/project/new.js", "utf8")).toBe("new");
    tell();
    expect(heard.slice(0, 2)).toEqual(["change /project/index.js", "add /project/new.js"]);
    expect(heard.some((text) => text.endsWith(" /project/dir"))).toBe(true);
    // without being asked to, it says nothing
    heard.length = 0;
    worker.markLazyInvalidated("/project/index.js");
    expect(heard).toEqual([]);
  });

  it("changes files and directories nothing looked at before", () => {
    const at = "/project/node_modules/tool";
    const files = ["unlink", "rename", "chmod", "utimes", "truncate", "append", "link", "copy"];
    // (a directory each: an operation must not profit from a listing made for another)
    for (const name of [...files, "taken", "full"]) main.writeFileSync(`${at}/${name}/a.js`, "aaa");
    main.mkdirSync(`${at}/empty`);
    main.symlinkSync("a.js", `${at}/taken/l.js`);

    worker.unlinkSync(`${at}/unlink/a.js`);
    expect(worker.readdirSync(`${at}/unlink`)).toEqual([]);
    worker.renameSync(`${at}/rename/a.js`, `${at}/rename/b.js`);
    expect(worker.readdirSync(`${at}/rename`)).toEqual(["b.js"]);
    worker.chmodSync(`${at}/chmod/a.js`, 0o755);
    worker.utimesSync(`${at}/utimes/a.js`, 5, 5);
    // still so when the content comes
    expect(worker.readFileSync(`${at}/utimes/a.js`, "utf8")).toBe("aaa");
    expect(worker.statSync(`${at}/utimes/a.js`).mtimeMs).toBe(5000);
    expect(worker.statSync(`${at}/chmod/a.js`).mode & 0o777).toBe(0o755);
    worker.truncateSync(`${at}/truncate/a.js`, 1);
    expect(worker.readFileSync(`${at}/truncate/a.js`, "utf8")).toBe("a");
    worker.appendFileSync(`${at}/append/a.js`, "b");
    expect(worker.readFileSync(`${at}/append/a.js`, "utf8")).toBe("aaab");
    worker.linkSync(`${at}/link/a.js`, `${at}/link/b.js`);
    expect(worker.readFileSync(`${at}/link/b.js`, "utf8")).toBe("aaa");
    worker.symlinkSync("a.js", `${at}/copy/s.js`);
    expect(worker.readFileSync(`${at}/copy/s.js`, "utf8")).toBe("aaa");

    expect(() => worker.mkdirSync(`${at}/taken`)).toThrow("EEXIST");
    expect(() => worker.symlinkSync("x", `${at}/taken/a.js`)).toThrow("EEXIST");
    expect(() => worker.linkSync("/project/index.js", `${at}/taken/a.js`)).toThrow("EEXIST");
    expect(worker.readlinkSync(`${at}/taken/l.js`)).toBe("a.js");
    expect(worker.realpathSync(`${at}/taken/l.js`)).toBe(`${at}/taken/a.js`);
    expect(() => worker.realpathSync(`${at}/taken/none.js`)).toThrow("ENOENT");
    expect(() => worker.rmdirSync(`${at}/full`)).toThrow("ENOTEMPTY");
    worker.rmdirSync(`${at}/empty`);
    expect(worker.existsSync(`${at}/empty`)).toBe(false);
  });

  it("a directory made here needs no listing", () => {
    worker.mkdirSync("/project/node_modules/made");
    handler.calls.readdir.length = 0;
    worker.mkdirSync("/project/node_modules/made/lib");
    expect(worker.existsSync("/project/node_modules/made/lib/a.js")).toBe(false);
    expect(worker.readdirSync("/project/node_modules/made")).toEqual(["lib"]);
    expect(handler.calls.readdir).toEqual([]);
  });

  it("what is removed here stays gone while the main thread hasn't heard of it", () => {
    for (const name of ["a.js", "b.js", "c.js", "d.js"]) {
      main.writeFileSync(`/project/${name}`, name);
      worker.markLazyInvalidated(`/project/${name}`);
    }
    main.writeFileSync("/project/sub/x.js", "x");
    worker.mkdirSync("/project/sub");
    worker.markLazyInvalidated("/project/sub/x.js");
    main.writeFileSync("/project/node_modules/tool/cache/old.js", "old");

    // a process tells the main thread what its watcher hears (process-worker-entry.ts)
    const told = new Map<string, string | null>();
    worker.watch("/", { recursive: true }, (_event, path) => {
      if (path) told.set(`/${path.replace(/^\//, "")}`, worker.kindSync(path));
    });
    worker.unlinkSync("/project/a.js");
    worker.removeTreeSync("/project/b.js");
    worker.renameSync("/project/c.js", "/project/c2.js");
    worker.removeTreeSync("/project/sub");
    expect(worker.readFileSync("/project/node_modules/tool/cache/old.js", "utf8")).toBe("old");
    worker.renameSync("/project/node_modules/tool/cache", "/project/node_modules/tool/cache2");

    const gone = [
      "/project/a.js", "/project/b.js", "/project/c.js", "/project/sub", "/project/sub/x.js",
      "/project/node_modules/tool/cache", "/project/node_modules/tool/cache/old.js",
    ];
    for (const path of gone) {
      expect([path, told.get(path), worker.existsSync(path)]).toEqual([path, null, false]);
    }
    expect(worker.readFileSync("/project/c2.js", "utf8")).toBe("c.js");
    expect(worker.readFileSync("/project/node_modules/tool/cache2/old.js", "utf8")).toBe("old");
    expect(worker.readdirSync("/project").sort()).toEqual(
      ["c2.js", "d.js", "index.js", "node_modules", "package.json"],
    );

    // until another process makes it again
    main.writeFileSync("/project/a.js", "again");
    worker.markLazyInvalidated("/project/a.js");
    expect(worker.readFileSync("/project/a.js", "utf8")).toBe("again");
  });

  it("markLazyInvalidated is a no-op without a miss handler (keeps stale copy)", () => {
    const plain = MemoryVolume.fromSnapshot({ entries: [{ path: "/a.txt", kind: "file", data: "" }] });
    plain.writeFileSync("/a.txt", "stale");
    plain.markLazyInvalidated("/a.txt");
    expect(plain.readFileSync("/a.txt", "utf8")).toBe("stale");
  });
});

describe("MemoryVolume lazy hydration through symlinks", () => {
  function setup() {
    const main = makeMainVolume();
    // workspace package linked into node_modules (absolute target)
    main.writeFileSync("/project/packages/pkg/package.json", '{"name":"@scope/pkg","main":"index.js"}');
    main.writeFileSync("/project/packages/pkg/index.js", "module.exports = 'ws';");
    main.mkdirSync("/project/node_modules/@scope", { recursive: true });
    main.symlinkSync("/project/packages/pkg", "/project/node_modules/@scope/pkg");
    // pnpm-style: the link and its target both live under node_modules
    main.writeFileSync("/project/node_modules/.pnpm/foo@1.0.0/node_modules/foo/index.js", "module.exports = 'foo';");
    main.symlinkSync(".pnpm/foo@1.0.0/node_modules/foo", "/project/node_modules/foo");
    // a bin link (relative, to a file)
    main.writeFileSync("/project/node_modules/lodash/bin.js", "#!/usr/bin/env node");
    main.mkdirSync("/project/node_modules/.bin", { recursive: true });
    main.symlinkSync("../lodash/bin.js", "/project/node_modules/.bin/lodash");
    const snap = new VFSBridge(main).createSnapshot({ excludeDirNames: ["node_modules"] });
    const worker = MemoryVolume.fromBinarySnapshot(snap);
    worker.setMissHandler(volumeBackedHandler(main), snap.lazyDirNames!);
    return worker;
  }

  it("resolves a linked workspace package", () => {
    const worker = setup();
    expect(worker.statSync("/project/node_modules/@scope/pkg").isDirectory()).toBe(true);
    expect(worker.readFileSync("/project/node_modules/@scope/pkg/index.js", "utf8")).toBe("module.exports = 'ws';");
    expect(worker.lstatSync("/project/node_modules/@scope/pkg").isSymbolicLink()).toBe(true);
    expect(worker.realpathSync("/project/node_modules/@scope/pkg")).toBe("/project/packages/pkg");
  });

  it("resolves a pnpm-style link whose target is itself lazy", () => {
    const worker = setup();
    expect(worker.existsSync("/project/node_modules/foo/index.js")).toBe(true);
    expect(worker.readFileSync("/project/node_modules/foo/index.js", "utf8")).toBe("module.exports = 'foo';");
    expect(worker.realpathSync("/project/node_modules/foo")).toBe("/project/node_modules/.pnpm/foo@1.0.0/node_modules/foo");
    expect(worker.existsSync("/project/node_modules/foo/missing.js")).toBe(false);
  });

  it("lists links and reads through a bin link", () => {
    const worker = setup();
    expect(worker.readdirSync("/project/node_modules").sort()).toEqual([".bin", ".pnpm", "@scope", "foo", "lodash"]);
    expect(worker.readdirSync("/project/node_modules/.bin")).toEqual(["lodash"]);
    expect(worker.readFileSync("/project/node_modules/.bin/lodash", "utf8")).toBe("#!/usr/bin/env node");
    expect(worker.statSync("/project/node_modules/.bin/lodash").size).toBe("#!/usr/bin/env node".length);
  });
});

describe("MemoryVolume lazy hydration after later main-thread changes", () => {
  it("finds a node_modules created after the process started", () => {
    const main = new MemoryVolume();
    main.writeFileSync("/project/index.js", "1");
    const snap = new VFSBridge(main).createSnapshot({ excludeDirNames: ["node_modules"] });
    const worker = MemoryVolume.fromBinarySnapshot(snap);
    worker.setMissHandler(volumeBackedHandler(main), ["node_modules"]);
    expect(worker.existsSync("/project/node_modules/late/index.js")).toBe(false);
    main.writeFileSync("/project/node_modules/late/index.js", "module.exports = 1;");
    worker.relistLazy(["/project/node_modules/late"]);
    expect(worker.readFileSync("/project/node_modules/late/index.js", "utf8")).toBe("module.exports = 1;");
  });

  it("finds packages mounted without notifications once told to list again", () => {
    const main = makeMainVolume();
    const mounted: string[][] = [];
    main.onSilentMount((paths) => mounted.push(paths));
    const snap = new VFSBridge(main).createSnapshot({ excludeDirNames: ["node_modules"] });
    const worker = MemoryVolume.fromBinarySnapshot(snap);
    worker.setMissHandler(volumeBackedHandler(main), snap.lazyDirNames!);
    expect(worker.readdirSync("/project/node_modules")).toEqual(["lodash"]);
    expect(worker.existsSync("/project/node_modules/fresh/index.js")).toBe(false);

    main.mountEntries([
      { path: "/project/node_modules/fresh", kind: "directory" },
      { path: "/project/node_modules/fresh/index.js", kind: "file", content: new TextEncoder().encode("module.exports = 'fresh';") },
    ]);
    expect(mounted).toEqual([["/project/node_modules/fresh", "/project/node_modules/fresh/index.js"]]);
    // what the process manager broadcasts: the parent directories
    worker.relistLazy(["/project/node_modules", "/project/node_modules/fresh"]);
    expect(worker.existsSync("/project/node_modules/fresh/index.js")).toBe(true);
    expect(worker.readFileSync("/project/node_modules/fresh/index.js", "utf8")).toBe("module.exports = 'fresh';");
    expect(worker.readdirSync("/project/node_modules").sort()).toEqual(["fresh", "lodash"]);
  });
});

describe("MemoryVolume lazy hydration of recoverable wasm", () => {
  it("asks for a node_modules .wasm by path, where the main thread can recover it", () => {
    const main = makeMainVolume();
    const snap = new VFSBridge(main).createSnapshot({ excludeDirNames: ["node_modules"] });
    const worker = MemoryVolume.fromBinarySnapshot(snap);
    const handler = volumeBackedHandler(main);
    // the main thread fetches a missing binary when asked for exactly it
    const wasmPath = "/node_modules/engine/engine.wasm";
    const recovering: VolumeMissHandler = {
      ...handler,
      stat(path) {
        if (path === wasmPath) main.writeFileSync(wasmPath, new Uint8Array([0, 0x61, 0x73, 0x6d]));
        return handler.stat(path);
      },
    };
    worker.setMissHandler(recovering, snap.lazyDirNames!);
    expect(worker.existsSync(wasmPath)).toBe(true);
    expect(worker.readFileSync(wasmPath)).toEqual(new Uint8Array([0, 0x61, 0x73, 0x6d]));
  });
});
