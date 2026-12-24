// A native package that isn't installed, such as @rolldown/binding-linux-x64-gnu, is answered with its WASI package
// when there is one. napi-rs loaders that name the binding's target (`__napiBindingTarget`, rolldown 1.6) fall back
// to the WASI package themselves, and refuse a WASI binding given in place of the native one, so for those the
// native package stays missing, as in Node.

import { describe, it, expect } from "vitest";
import { ScriptEngine } from "../script-engine";
import { MemoryVolume } from "../memory-volume";

function createEngine(wasiIndex: string) {
  const vol = new MemoryVolume();
  const dir = "/project/node_modules/@demo/binding-wasm32-wasi";
  vol.mkdirSync(dir, { recursive: true });
  vol.writeFileSync(`${dir}/package.json`, JSON.stringify({ name: "@demo/binding-wasm32-wasi", version: "1.0.0", main: "index.cjs" }));
  vol.writeFileSync(`${dir}/index.cjs`, wasiIndex);
  return new ScriptEngine(vol, { cwd: "/project" });
}

const tryNative = [
  "let native = null, code = null;",
  "try { native = require('@demo/binding-linux-x64-gnu'); } catch (e) { code = e.code; }",
  "const wasi = require('@demo/binding-wasm32-wasi');",
  "module.exports = { native: native && native.hello, code, wasi: wasi.hello };",
].join("\n");

describe("a missing native napi-rs package", () => {
  it("is answered with its WASI package", () => {
    const engine = createEngine("module.exports = { hello: 'wasi' };");
    expect(engine.execute(tryNative, "/project/__entry.js").exports).toEqual({ native: "wasi", code: null, wasi: "wasi" });
  });

  it("stays missing when the WASI binding names its target", () => {
    const engine = createEngine(
      "module.exports = { hello: 'wasi' };\n" +
        "Object.defineProperty(module.exports, '__napiBindingTarget', { value: 'wasm32-wasi', enumerable: true, configurable: true, writable: true });",
    );
    expect(engine.execute(tryNative, "/project/__entry.js").exports).toEqual({ native: null, code: "MODULE_NOT_FOUND", wasi: "wasi" });
  });
});
