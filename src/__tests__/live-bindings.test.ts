// ES module bindings are live: an importer sees it when the exporting module
// assigns an exported variable again, also through other modules. The
// expected values are what Node has for the same files.
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import { esmToCjs } from "../syntax-transforms";
import { SourceTextModule } from "../polyfills/vm";

type Files = Record<string, string>;

/** What /app/m.mjs exports as `r`. */
async function resultOf(files: Files): Promise<unknown> {
  const vol = new MemoryVolume();
  for (const [name, text] of Object.entries(files)) {
    const path = `/app/${name}`;
    vol.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    vol.writeFileSync(path, text);
  }
  const { exports } = (await new ScriptEngine(vol, { cwd: "/app" }).runFileTLA("/app/m.mjs")) as any;
  return exports.r;
}

const COUNTER = "export let n = 0\nexport const inc = () => { n++ }";

describe("an exported variable that a function assigns", () => {
  const exporters: Array<[name: string, source: string]> = [
    ["export let", COUNTER],
    ["export var", "export var n = 0\nexport function inc() { n += 1 }"],
    ["a list at the end", "let n = 0\nconst inc = () => ++n\nexport { n, inc }"],
    ["a list at the start", "export { n, inc }\nlet n = 0\nfunction inc() { n = n + 1 }"],
    ["renamed", "let count = 0\nexport { count as n, inc }\nconst inc = () => { count++ }"],
    ["under several names", "let n = 0\nexport { n as default, n as other, n }\nexport const inc = () => { n++ }"],
    ["a var in a block", "{ var n = 0 }\nexport { n }\nexport const inc = () => { n++ }"],
    ["a pattern", "export let n = 0, o = 1\nexport const inc = () => { [n, { a: o = 5 }] = [o, {}] }"],
    ["a loop", "export let n = 0\nexport const inc = () => { for (n of [3, 1]); }"],
    ["a loop with a block", "export let n = 0\nexport const inc = () => { for (n in [3, 1]) { n = +n } }"],
    ["a module that awaits", "export let n = 5\nawait null\nn = 0\nexport const inc = () => { n++ }"],
  ];
  const importers: Array<[name: string, files: Files]> = [
    ["a named import", { "m.mjs": "import { n, inc } from './a.mjs'\nconst r = [n]\ninc()\nr.push(n)\nexport { r }" }],
    ["a renamed import", { "m.mjs": "import { n as x, inc } from './a.mjs'\nconst get = () => x\nconst r = [get()]\ninc()\nr.push(get())\nexport { r }" }],
    ["a namespace", { "m.mjs": "import * as a from './a.mjs'\nconst r = [a.n]\na.inc()\nr.push(a.n)\nexport { r }" }],
    ["import()", { "m.mjs": "const a = await import('./a.mjs')\nconst r = [a.n]\na.inc()\nr.push(a.n)\nexport { r }" }],
    ["export ... from", { "b.mjs": "export { n as x, inc } from './a.mjs'", "m.mjs": "import { x, inc } from './b.mjs'\nconst r = [x]\ninc()\nr.push(x)\nexport { r }" }],
    ["export *", { "b.mjs": "export * from './a.mjs'", "m.mjs": "import { n, inc } from './b.mjs'\nconst r = [n]\ninc()\nr.push(n)\nexport { r }" }],
    ["an import that is exported", { "b.mjs": "export { n, inc }\nimport { n, inc } from './a.mjs'", "m.mjs": "import { n, inc } from './b.mjs'\nconst r = [n]\ninc()\nr.push(n)\nexport { r }" }],
    ["several modules", {
      "b.mjs": "export * from './a.mjs'",
      "c.mjs": "import { n as q, inc } from './b.mjs'\nexport { q, inc }",
      "d.mjs": "export * as ns from './c.mjs'",
      "m.mjs": "import { ns } from './d.mjs'\nconst r = [ns.q]\nns.inc()\nr.push(ns.q)\nexport { r }",
    }],
  ];
  describe.each(exporters)("%s", (_name, source) => {
    it.each(importers)("is seen by %s", async (_importer, files) => {
      expect(await resultOf({ "a.mjs": source, ...files })).toEqual([0, 1]);
    });
  });
});

describe("live bindings", () => {
  const cases: Array<[name: string, files: Files, expected: unknown]> = [
    ["a default import", {
      "a.mjs": "let n = 0\nexport { n as default }\nexport const inc = () => { n++ }",
      "b.mjs": "export { default, default as q } from './a.mjs'",
      "m.mjs": "import n, { inc } from './a.mjs'\nimport b, { q } from './b.mjs'\ninc()\nexport const r = [n, b, q]",
    }, [1, 1, 1]],
    ["`export default n` exports the value", {
      "a.mjs": "let n = 0\nexport default n\nexport const inc = () => { n++ }",
      "m.mjs": "import n, { inc } from './a.mjs'\ninc()\nexport const r = n",
    }, 0],
    ["a name that is a string", {
      "a.mjs": "let n = 0\nexport { n as 'a-b' }\nexport const inc = () => { n++ }",
      "m.mjs": "import { 'a-b' as x, inc } from './a.mjs'\ninc()\nexport const r = x",
    }, 1],
    ["every importer", {
      "a.mjs": COUNTER,
      "x.mjs": "import { n } from './a.mjs'\nexport const x = () => n",
      "y.mjs": "import { n as q } from './a.mjs'\nexport const y = () => q",
      "m.mjs": "import { x } from './x.mjs'\nimport { y } from './y.mjs'\nimport { inc } from './a.mjs'\ninc()\ninc()\nexport const r = [x(), y()]",
    }, [2, 2]],
    ["results of the assignments", {
      "a.mjs": "export let n = 1, o = 0\nexport const f = () => [n++, n--, ++n, n **= 3, n ??= 4, n &&= 8, n ||= 9, o = n = 7]",
      "m.mjs": "import { n, o, f } from './a.mjs'\nexport const r = [f(), n, o]",
    }, [[1, 2, 2, 8, 8, 8, 8, 7], 7, 7]],
    ["code without semicolons", {
      "a.mjs": "export let n = 0\nlet o = 1\nexport const f = () => {\n  o\n  ++n\n  o\n  n = 2\n  ;[n] = [3]\n  return n\n}",
      "m.mjs": "import { n, f } from './a.mjs'\nexport const r = [f(), n]",
    }, [3, 3]],
    ["other ways to write it", {
      "a.mjs": [
        "export let n = 0, é = 0, all = []",
        "export const ways = [",
        "  () => { ({ a: { n } } = { a: { n: 1 } }) },",
        "  () => { [[n]] = [[2]] },",
        "  () => { (n) = 3 },",
        "  () => { (n)++ },",
        "  () => { ++(n) },",
        "  () => { n",
        "    = 6 },",
        "  () => { for (const a of [0]) for ([n] of [[7]]); },",
        "  () => { for ({ n } of [{ n: 8 }]) {} },",
        "  () => { [...all] = [1]; n = 9 },",
        "  () => { n >>>= 1; n <<= 1; n ||= 5; n &&= n + 2 },",
        "  () => { é = 11; n = é },",
        "]",
      ].join("\n"),
      "m.mjs": "import { n, é, all, ways } from './a.mjs'\nexport const r = ways.map((f) => (f(), n)).concat(all, é)",
    }, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 1, 11]],
    ["minified code", {
      "a.mjs": "let n=0,o=0;const f=a=>{if(a)return[n,o]=a;else[n]=[3];return++n},g=()=>{for(n of[1])o++;do--n;while(n>0)};export{n,o,f,g}",
      "m.mjs": "import { n, o, f, g } from './a.mjs'\nconst r = [f([1, 2]), n, o, f(), n]\ng()\nr.push(n, o)\nexport { r }",
    }, [[1, 2], 1, 2, 4, 4, 0, 3]],
    ["loops", {
      "a.mjs": [
        "export let n = 0",
        "const seen = []",
        "const see = () => seen.push(read())",
        "let read",
        "export const f = (r) => {",
        "  read = r",
        "  for (n of [1, 2]) see()",
        "  for (n of [3])n = 4;see()",
        "  for (n of [5]){n = 6;see()}",
        "  for (n of [7])see();n = 8",
        "  for (n of [9]) for (n of [10]) see()",
        "  for (n in { x: 1 })",
        "    if (n) see()",
        "  for (n = 11; n < 13; n++) see()",
        "  for (const a of [n = 20, n++]) see()",
        "  return seen",
        "}",
      ].join("\n"),
      "m.mjs": "import { n, f } from './a.mjs'\nexport const r = [...f(() => n), n]",
    }, [1, 2, 4, 6, 7, 10, "x", 11, 12, 21, 21, 21]],
    ["variables inside functions with the same name", {
      "a.mjs": [
        "export let n = 1",
        "export const f = () => { let n = 5; n++; return n }",
        "export function g(n) { n = 7; return n }",
        "export function v() { n = 8; var n; return n }",
        "export function h() { { const n = 1 } for (let n of [1]) n; try { throw 2 } catch (n) { n = 9 } n = 3 }",
      ].join("\n"),
      "m.mjs": "import { n, f, g, v, h } from './a.mjs'\nconst r = [f(), g(1), v(), n]\nh()\nr.push(n)\nexport { r }",
    }, [6, 7, 8, 1, 3]],
    ["classes, generators and async functions", {
      "a.mjs": [
        "export let n = 0",
        "export class K { x = n++; static s = 1; set v(x) { n = x } }",
        "export function* gen() { n = yield 1 }",
        "export const later = async () => { n = await Promise.resolve(4) }",
      ].join("\n"),
      "m.mjs": "import { n, K, gen, later } from './a.mjs'\nconst k = new K()\nconst r = [n]\nk.v = 2\nr.push(n)\nconst g = gen()\ng.next()\ng.next(3)\nr.push(n)\nawait later()\nr.push(n)\nexport { r }",
    }, [1, 2, 3, 4]],
    ["a module's own export wins from export *", {
      "a.mjs": "export let n = 0, o = 0\nexport const inc = () => { n++; o++ }",
      "b.mjs": "export * from './a.mjs'\nlet n = 'own'\nexport { n }\nexport const set = () => { n = 'changed' }",
      "m.mjs": "import { n, o, inc, set } from './b.mjs'\ninc()\nconst r = [n, o]\nset()\nr.push(n)\nexport { r }",
    }, ["own", 1, "changed"]],
    ["modules that import each other", {
      "index.mjs": "export * from './a.mjs'\nexport * from './b.mjs'",
      "a.mjs": "import { b } from './index.mjs'\nexport let a = 1\nexport const setA = (v) => { a = v }\nexport const getB = () => b",
      "b.mjs": "import { a } from './index.mjs'\nexport let b = 2\nexport const setB = (v) => { b = v }\nexport const getA = () => a",
      "m.mjs": "import { a, b, setA, setB, getA, getB } from './index.mjs'\nconst r = [a, b, getA(), getB()]\nsetA(10)\nsetB(20)\nr.push(a, b, getA(), getB())\nexport { r }",
    }, [1, 2, 1, 2, 10, 20, 10, 20]],
    ["modules that export each other's variables", {
      "a.mjs": "import { y, setY } from './b.mjs'\nexport let x = 'x'\nexport const setX = (v) => { x = v }\nexport { y, setY }",
      "b.mjs": "import { x } from './a.mjs'\nexport let y = 'y'\nexport const setY = (v) => { y = v }\nexport { x }",
      "m.mjs": "import { x, y, setX, setY } from './a.mjs'\nimport { x as x2 } from './b.mjs'\nconst r = [x, y, x2]\nsetX(1)\nsetY(2)\nr.push(x, y, x2)\nexport { r }",
    }, ["x", "y", "x", 1, 2, 1]],
    ["a package with other files for require and import", {
      "node_modules/p/package.json": '{ "name": "p", "exports": { "import": "./i.mjs", "require": "./r.cjs" } }',
      "node_modules/p/i.mjs": COUNTER,
      "node_modules/p/r.cjs": "exports.n = 'cjs'; exports.inc = () => {}",
      "m.mjs": "import { n, inc } from 'p'\ninc()\nexport const r = n",
    }, 1],
    ["a CommonJS module's exports are copied", {
      "c.cjs": "exports.n = 0; exports.inc = () => { exports.n++ }",
      "m.mjs": "import c, { n, inc } from './c.cjs'\ninc()\nexport const r = [n, c.n]",
    }, [0, 1]],
    ["require() of an ES module", {
      "a.mjs": COUNTER,
      "c.cjs": "const a = require('./a.mjs'); a.inc(); module.exports = a.n",
      "m.mjs": "import c from './c.cjs'\nimport { n } from './a.mjs'\nexport const r = [c, n]",
    }, [1, 1]],
  ];
  it.each(cases)("%s", async (_name, files, expected) => {
    expect(await resultOf(files)).toEqual(expected);
  });

  it("keep the lines of a stack trace", async () => {
    const r = (await resultOf({
      "a.mjs": "export let n = 0\nexport const f = () => {\n  for (n of [1])\n    n = 2\n  n = 3\n  throw new Error('x')\n}",
      "m.mjs": "import { f } from './a.mjs'\nlet r\ntry { f() } catch (e) { r = e.stack }\nexport { r }",
    })) as string;
    expect(r).toContain("/app/a.mjs:6:9");
    expect(r).toContain("/app/m.mjs:3:7");
  });

  it("work in vm modules", async () => {
    const sources: Files = {
      a: "export let n = 0; export const inc = () => { n++ };",
      b: "export * from 'a'; import { n } from 'a'; export { n as x };",
      c: "import { back } from 'd'; export let y = 1; export const setY = (v) => { y = v }; export { back };",
      d: "import { y } from 'c'; export const back = () => y;",
      m: "import { n, x, inc } from 'b'; import { back, setY } from 'c'; const r = [n, x, back()]; inc(); setY(2); r.push(n, x, back()); export { r };",
    };
    const modules = new Map<string, SourceTextModule>();
    const load = (name: string): SourceTextModule => {
      let mod = modules.get(name);
      if (!mod) modules.set(name, (mod = new SourceTextModule(sources[name], { identifier: name })));
      return mod;
    };
    const m = load("m");
    await m.link((specifier: string) => load(specifier));
    await m.evaluate();
    expect((m.namespace as any).r).toEqual([0, 0, 1, 1, 1, 2]);
  });
});

describe("an exported function or class that is assigned again", () => {
  const exporters: Array<[name: string, source: string]> = [
    ["export function", "export function f() { return 0 }\nexport const set = () => { f = () => 1 }"],
    ["a list", "export { f, set }\nfunction f() { return 0 }\nfunction set() { f = () => 1 }"],
    ["a list at the end", "function f() { return 0 }\nfunction set() { f = () => 1 }\nexport { f, set }"],
    ["under two names", "export function f() { return 0 }\nexport const set = () => { f = () => 1 }\nexport { f as 'g-h', f as i }"],
    ["a function that replaces itself", "export function f() { f = () => 1; return 0 }\nexport const set = () => f()"],
    ["export class", "export class f { static call() { return 0 } }\nexport const set = () => { f = () => 1 }"],
    ["a class in a list", "class f { static call() { return 0 } }\nconst set = () => { f = () => 1 }\nexport { f, set }"],
  ];
  const importers: Array<[name: string, files: Files]> = [
    ["a named import", { "m.mjs": "import { f, set } from './a.mjs'\nconst r = [f.call()]\nset()\nr.push(f.call())\nexport { r }" }],
    ["a namespace", { "m.mjs": "import * as a from './a.mjs'\nconst r = [a.f.call()]\na.set()\nr.push(a.f.call())\nexport { r }" }],
    ["import()", { "m.mjs": "const a = await import('./a.mjs')\nconst r = [a.f.call()]\na.set()\nr.push(a.f.call())\nexport { r }" }],
    ["other modules", {
      "b.mjs": "export * from './a.mjs'",
      "c.mjs": "export { f as x, set } from './b.mjs'",
      "m.mjs": "import { x, set } from './c.mjs'\nconst r = [x.call()]\nset()\nr.push(x.call())\nexport { r }",
    }],
  ];
  describe.each(exporters)("%s", (_name, source) => {
    it.each(importers)("is seen by %s", async (_importer, files) => {
      expect(await resultOf({ "a.mjs": source, ...files })).toEqual([0, 1]);
    });
  });

  it.each([
    ["the only export", "export default function f() { f = () => 1; return 0 }", ""],
    ["next to others", "export default function f() { f = () => 1; return 0 }\nexport const a = 1", ""],
    ["a class", "export default class f { static call() { f.next(); return 0 } static next() { set() } }\nconst set = () => { f = () => 1 }", ""],
    ["passed on", "export default function f() { f = () => 1; return 0 }", "export { default } from './a.mjs'"],
  ])("is seen by a default import: %s", async (_name, source, between) => {
    const from = between ? "./b.mjs" : "./a.mjs";
    const m = `import f from '${from}'\nimport * as ns from '${from}'\nexport const r = [f.call(), f.call(), ns.default === f]`;
    expect(await resultOf({ "a.mjs": source, "b.mjs": between, "m.mjs": m })).toEqual([0, 1, true]);
  });

  it("while the module loads, and in a circular import", async () => {
    expect(
      await resultOf({
        "a.mjs": "import { early, late } from './b.mjs'\nexport function f() { return 0 }\nf = ((old) => () => old() + 1)(f)\nexport { early, late }",
        "b.mjs": "import { f } from './a.mjs'\nexport const early = f()\nexport const late = () => f()",
        "m.mjs": "import { f, early, late } from './a.mjs'\nexport const r = [early, f(), late()]",
      }),
    ).toEqual([0, 1, 1]);
  });

  it("in vm modules", async () => {
    const a = new SourceTextModule("export default function f() { f = () => 1; return 0 }\nexport { f };", { identifier: "a" });
    const m = new SourceTextModule("import d, { f } from 'a'; export const r = [d(), d(), f()];", { identifier: "m" });
    await m.link(() => a);
    await m.evaluate();
    expect((m.namespace as any).r).toEqual([0, 1, 1]);
  });
});

describe("the conversion of other modules", () => {
  const convert = (code: string): string =>
    esmToCjs(code, { exportTarget: "m.exports", importCall: "imp", liveImports: true });

  it.each([
    ["a variable that only the module itself assigns", "let n = 0\nn = 1\nfor (n of [2]);\nexport { n }"],
    ["a function with a local variable of the same name", "export function f() { let f; f = 1; return f }\nexport class A { f = 1; m(A) { A = 2; this.f = 3 } }"],
    ["a constant", "export const n = 0\nexport const f = (n) => { n = 1 }"],
    ["an assignment to another variable of that name", "export let n = 0\nexport const f = () => { let n; n = 1 }"],
    ["an assignment to a property", "export let n = {}\nexport const f = () => { n.a = 1; n[0]++ }"],
    ["text that looks like an assignment", "export let n = 0\nexport const f = () => 'n = 1' /* n++ */"],
  ])("leaves out the announcements for %s", (_name, code) => {
    expect(convert(code)).not.toContain("__liveExport");
  });
});
