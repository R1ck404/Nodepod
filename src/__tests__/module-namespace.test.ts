// What `import * as ns` and import() give for an ES module: its exports and
// nothing else. The expected values are what Node has for the same files.
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";

type Files = Record<string, string>;

/** What /app/m.mjs exports as `r`. */
async function resultOf(files: Files): Promise<any> {
  const vol = new MemoryVolume();
  vol.mkdirSync("/app", { recursive: true });
  for (const [name, text] of Object.entries(files)) vol.writeFileSync(`/app/${name}`, text);
  const { exports } = (await new ScriptEngine(vol, { cwd: "/app" }).runFileTLA("/app/m.mjs")) as any;
  return exports.r;
}

const READ = `
import * as ns from './d.mjs'
const dynamic = await import('./d.mjs')
export const r = { keys: Object.keys(ns).sort(), value: ns.default, same: dynamic === ns }`;

describe("the namespace of an ES module", () => {
  const E = { "e.mjs": "export default { title: 1 }; export const w = 1", "only.mjs": "export default { title: 1 }" };
  const cases: Array<[name: string, source: string, keys: string[], value: unknown]> = [
    ["only a default: an object", "export default { title: 1, args: 2 }", ["default"], { title: 1, args: 2 }],
    ["only a default: an array", "export default [1, 2]", ["default"], [1, 2]],
    ["only a default: a string", "export default 'ab'", ["default"], "ab"],
    ["only a default: null", "export default null", ["default"], null],
    ["only a default: undefined", "export default undefined", ["default"], undefined],
    ["only a default: frozen", "export default Object.freeze({ q: 1 })", ["default"], { q: 1 }],
    ["only a default: something compiled", "export default { __esModule: true, default: 3 }", ["default"], { __esModule: true, default: 3 }],
    ["only a default, after an await", "export default await { t: 1 }", ["default"], { t: 1 }],
    ["a default next to others", "export default { title: 1 }\nexport const Primary = 1", ["Primary", "default"], { title: 1 }],
    ["a default with a key that is also exported", "export const title = 9\nexport default { title: 1 }", ["default", "title"], { title: 1 }],
    ["no default", "export const b = 1\nexport function c() {}", ["b", "c"], undefined],
    ["a default from a list", "const x = { m: 1 }\nexport { x as default, x as y }", ["default", "y"], { m: 1 }],
    ["a default from elsewhere", "export { default } from './only.mjs'", ["default"], { title: 1 }],
    ["everything from elsewhere but its default", "export * from './e.mjs'\nexport * from './only.mjs'", ["w"], undefined],
    ["nothing", "export {}", [], undefined],
    ["only imports", "import './e.mjs'", [], undefined],
    ["only code", "globalThis.nothing", [], undefined],
  ];
  it.each(cases)("%s", async (_name, source, keys, value) => {
    expect(await resultOf({ ...E, "d.mjs": source, "m.mjs": READ })).toEqual({ keys, value, same: true });
  });

  it("only a default: a function", async () => {
    const r = await resultOf({ "d.mjs": "export default function f() { return 1 }", "m.mjs": READ });
    expect([r.keys, r.value(), r.same]).toEqual([["default"], 1, true]);
  });

  it("of an empty file in a package of ES modules", async () => {
    const r = await resultOf({ "package.json": '{"type":"module"}', "d.js": "", "m.mjs": "export const r = Object.keys(await import('./d.js'))" });
    expect(r).toEqual([]);
  });

  it("inside another namespace", async () => {
    const r = await resultOf({ ...E, "d.mjs": "export * as only from './only.mjs'", "m.mjs": "import { only } from './d.mjs'\nexport const r = [Object.keys(only), only.default]" });
    expect(r).toEqual([["default"], { title: 1 }]);
  });

  it("has the values of now", async () => {
    const r = await resultOf({
      "d.mjs": "export let n = 1\nexport const inc = () => { n++ }",
      "m.mjs": "const ns = await import('./d.mjs')\nns.inc()\nexport const r = ns.n",
    });
    expect(r).toBe(2);
  });

  it("of a module that imports this one gets its default later", async () => {
    const r = await resultOf({
      "a.mjs": "import './b.mjs'\nexport default { a: 1 }",
      "b.mjs": "import * as a from './a.mjs'\nexport const read = () => a.default",
      "m.mjs": "import './a.mjs'\nimport { read } from './b.mjs'\nexport const r = read()",
    });
    expect(r).toEqual({ a: 1 });
  });

  it("without waiting, in a module that is required", async () => {
    const r = await resultOf({
      ...E,
      "t.mjs": "import * as only from './only.mjs'\nconst dynamic = await import('./only.mjs')\nexport const keys = [Object.keys(only), Object.keys(dynamic)]",
      "m.mjs": "import { createRequire } from 'node:module'\nexport const r = createRequire(import.meta.url)('./t.mjs').keys",
    });
    expect(r).toEqual([["default"], ["default"]]);
  });
});

describe("the default of a CommonJS module", () => {
  const read = "import a, { default as b, x } from './c.cjs'\nimport { default as c } from './c.cjs'\nexport { default as d } from './c.cjs'\nimport { d } from './m.mjs'\nexport const r = [a, b, c, d, (await import('./c.cjs')).default, x]";

  it("is everything it exports", async () => {
    const all = { x: 1 };
    expect(await resultOf({ "c.cjs": "exports.x = 1", "m.mjs": read })).toEqual([all, all, all, all, all, 1]);
  });

  it("is also that when it was compiled from a module without one (uuid, tslib)", async () => {
    const all = { __esModule: true, x: 1 };
    expect(await resultOf({ "c.cjs": "exports.__esModule = true; exports.x = 1", "m.mjs": read })).toEqual([all, all, all, all, all, 1]);
  });

  it("is its own default when it has one", async () => {
    const r = await resultOf({ "c.cjs": "exports.__esModule = true; exports.default = 'd'; exports.x = 1", "m.mjs": read });
    expect(r).toEqual(["d", "d", "d", "d", "d", 1]);
  });
});

describe("what stays as it was", () => {
  it("require() of a module with only a default gives that", async () => {
    const r = await resultOf({
      "d.mjs": "export default { title: 1 }",
      "c.cjs": "module.exports = require('./d.mjs')",
      "m.mjs": "import r from './c.cjs'\nexport { r }",
    });
    expect(r).toEqual({ title: 1 });
  });

  it("import() of CommonJS has its exports and the whole as default", async () => {
    const r = await resultOf({ "c.cjs": "exports.x = 1", "m.mjs": "export const r = { ...(await import('./c.cjs')) }" });
    expect(r).toEqual({ x: 1, default: { x: 1 } });
  });

  it("a file that imports, and exports the CommonJS way", async () => {
    const r = await resultOf({
      "c.js": "import { sep } from 'node:path'\nmodule.exports = { sep }",
      "m.mjs": "import c, { sep } from './c.js'\nexport const r = [c.sep, sep]",
    });
    expect(r).toEqual(["/", "/"]);
  });
});
