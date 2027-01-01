import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { enableCompileCache, constants, stripTypeScriptTypes } from "../polyfills/module";
import { buildProcessEnv } from "../polyfills/process";
import { ScriptEngine } from "../script-engine";

function run(files: Record<string, string>, code: string, env: Record<string, string> = {}): any {
  const vol = new MemoryVolume();
  vol.mkdirSync("/app", { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    vol.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    vol.writeFileSync(path, text);
  }
  return new ScriptEngine(vol, { cwd: "/app", env }).execute(code, "/app/index.cjs").exports;
}

describe("process.loadEnvFile", () => {
  it("sets what isn't set yet", () => {
    const seen = run(
      { "/app/.env": "FROM_FILE=file\nSET=file\nEMPTY=file\n", "/app/conf/other.env": "OTHER='a b'" },
      `process.loadEnvFile();
       process.loadEnvFile("conf/other.env");
       const { FROM_FILE, SET, EMPTY, OTHER } = process.env;
       module.exports = { FROM_FILE, SET, EMPTY, OTHER };`,
      { SET: "before", EMPTY: "" },
    );
    expect(seen).toEqual({ FROM_FILE: "file", SET: "before", EMPTY: "", OTHER: "a b" });
  });

  it("says when there is no file", () => {
    const code = run({}, `try { process.loadEnvFile(); } catch (error) { module.exports = error.code; }`);
    expect(code).toBe("ENOENT");
  });
});

describe("process.getBuiltinModule", () => {
  it("gives the module that require gives, and undefined for the rest", () => {
    const seen = run(
      { "/app/node_modules/dep/index.js": "" },
      `const get = process.getBuiltinModule;
       module.exports = [get("fs") === require("fs"), get("node:path") === require("path"),
         get("dep"), get("./x"), get("test"), typeof get("node:test")];`,
    );
    expect(seen).toEqual([true, true, undefined, undefined, undefined, "function"]);
  });
});

describe("process.finalization", () => {
  it("cleans up once when the process ends", () => {
    const process = buildProcessEnv();
    const seen: unknown[] = [];
    const [kept, dropped, early] = [{ name: "kept" }, { name: "dropped" }, { name: "early" }];
    const { finalization } = process;
    finalization!.register(kept, (object, event) => seen.push([object, event]));
    finalization!.register(dropped, () => seen.push("dropped"));
    finalization!.registerBeforeExit(early, (object, event) => seen.push([object, event]));
    finalization!.unregister(dropped);
    process.emit("beforeExit", 0);
    process.emit("exit", 0);
    process.emit("exit", 0);
    expect(seen).toEqual([[early, "beforeExit"], [kept, "exit"]]);
  });
});

describe("process.ref and process.unref", () => {
  it("call the object's own way first", () => {
    const process = buildProcessEnv();
    const calls: string[] = [];
    const timer = { ref: () => calls.push("ref"), unref: () => calls.push("unref") };
    process.ref!(timer);
    process.unref!(timer);
    process.ref!({ ...timer, [Symbol.for("nodejs.ref")]: () => calls.push("symbol") });
    process.ref!(null);
    process.unref!({});
    expect(calls).toEqual(["ref", "unref", "symbol"]);
  });
});

describe("process.versions", () => {
  it("belongs to the Node version it says it is", () => {
    const { version, versions } = buildProcessEnv();
    expect(version).toBe(`v${versions.node}`);
    expect({ major: versions.node.split(".")[0], modules: versions.modules, v8: versions.v8.split(".")[0] })
      .toEqual({ major: "22", modules: "127", v8: "12" });
  });
});

describe("module.findPackageJSON", () => {
  const files = {
    "/app/package.json": '{"name":"self","exports":"./src/a.js"}',
    "/app/src/a.js": "",
    "/app/src/deep/b.js": "",
    "/app/src/deep/package.json": "{}",
    "/app/node_modules/dep/package.json": "{}",
    "/app/node_modules/dep/lib/x.js": "",
    "/app/node_modules/@s/p/package.json": "{}",
  };
  const find = (specifier: string) =>
    run(files, `const { findPackageJSON } = require("module");
      try { module.exports = { found: findPackageJSON(${JSON.stringify(specifier)}, "/app/src/a.js") }; }
      catch (error) { module.exports = { code: error.code }; }`);

  it.each([
    ["dep", "/app/node_modules/dep/package.json"],
    ["dep/lib/x.js", "/app/node_modules/dep/package.json"],
    ["@s/p/any", "/app/node_modules/@s/p/package.json"],
    ["self", "/app/package.json"],
    ["./deep/b.js", "/app/src/deep/package.json"],
    ["..", "/app/package.json"],
    ["/app/node_modules/dep/lib/x.js", "/app/node_modules/dep/package.json"],
    ["file:///app/src/deep/b.js", "/app/src/deep/package.json"],
  ])("finds that of %s", (specifier, found) => {
    expect(find(specifier)).toEqual({ found });
  });

  it.each([
    ["nope", "ERR_MODULE_NOT_FOUND"],
    ["./nope.js", "ERR_MODULE_NOT_FOUND"],
    ["@s", "ERR_INVALID_MODULE_SPECIFIER"],
  ])("refuses %s", (specifier, code) => {
    expect(find(specifier)).toEqual({ code });
  });
});

describe("module.stripTypeScriptTypes", () => {
  it("takes the types out and keeps the lines", () => {
    const code = "const a: number = 1;\ninterface X { a: string }\nexport { a };";
    const stripped = stripTypeScriptTypes(code);
    expect(stripped).not.toMatch(/number|interface/);
    expect(stripped.split("\n")).toHaveLength(3);
    expect(stripTypeScriptTypes("let a: A;", { sourceUrl: "a.ts" })).toMatch(/\n\n\/\/# sourceURL=a\.ts$/);
  });

  it("adds a source map to transformed code", () => {
    const code = stripTypeScriptTypes("enum E { A }\nexport { E };", { mode: "transform", sourceMap: true, sourceUrl: "é.ts" });
    const map = Buffer.from(code.split("base64,")[1], "base64").toString();
    expect(JSON.parse(map)).toEqual({ version: 3, sources: ["é.ts"], names: [], mappings: "AAAA;AACA" });
  });

  it("checks its options", () => {
    for (const options of [{ mode: "x" }, { sourceMap: true }]) {
      expect(() => stripTypeScriptTypes("a", options as never)).toThrow(
        expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" }),
      );
    }
  });
});

describe("module.enableCompileCache", () => {
  it("says that it is off", () => {
    expect(enableCompileCache().status).toBe(constants.compileCacheStatus.DISABLED);
  });
});
