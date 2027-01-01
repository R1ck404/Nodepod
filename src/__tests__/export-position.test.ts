// The place of `export { a }` means nothing in an ES module: it may stand
// above the declaration of `a`, or above the code that gives `a` its value.
// The expected values are what Node has for the same source.
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import { esmToCjs } from "../syntax-transforms";
import { SourceTextModule } from "../polyfills/vm";

/** What `import * as m` of /app/m.mjs has. */
async function namespaceOf(source: string, files: Record<string, string> = {}): Promise<Record<string, any>> {
  const vol = new MemoryVolume();
  vol.mkdirSync("/app", { recursive: true });
  for (const [name, text] of Object.entries({ "m.mjs": source, ...files })) vol.writeFileSync(`/app/${name}`, text);
  vol.writeFileSync("/app/main.mjs", "import * as m from './m.mjs';\nexport const names = Object.keys(m).sort();\nexport const values = { ...m };");
  const { exports } = (await new ScriptEngine(vol, { cwd: "/app" }).runFileTLA("/app/main.mjs")) as any;
  expect(exports.names).not.toContain("undefined");
  return exports.values;
}

describe("export { ... } above what it exports", () => {
  const cases: Array<[name: string, source: string, expected: Record<string, unknown>]> = [
    ["const", "export { a as b }\nconst a = { c: 1 }", { b: { c: 1 } }],
    ["let, assigned again", "export { a }\nlet a = 1\na = 2", { a: 2 }],
    ["var", "export { a }\nvar a = 1", { a: 1 }],
    ["var, filled in later", "export { E }\nvar E;\n(function (E) { E.A = 1 })(E || (E = {}))", { E: { A: 1 } }],
    ["var in a block", "export { a, i }\nif (true) { var a = 3 }\nfor (var i = 0; i < 3; i++);", { a: 3, i: 3 }],
    ["a pattern", "export { a, b as c, r }\nconst { a, x: [b = 2], ...r } = { a: 1, x: [], y: 3 }", { a: 1, c: 2, r: { y: 3 } }],
    ["an exported declaration", "export { a as b }\nexport const a = 1", { a: 1, b: 1 }],
    ["an import", "export { q, d as e }\nimport d, { q } from './dep.mjs'", { q: 9, e: 8 }],
    ["top-level await", "export { a, b }\nconst a = await Promise.resolve(4)\nlet b\nb = await 5", { a: 4, b: 5 }],
    ["statements without semicolons", "export { a, b }\nconst a = [1]\n;[2].map((x) => a.push(x))\nlet b = a.length\n;(() => { b++ })()", { a: [1, 2], b: 3 }],
    ["everything on one line", "export{a,b};const a=1;let b=2;b=3", { a: 1, b: 3 }],
    ["two lists", "export { a }\nconst a = 1\nlet b = a\nexport { b }\nb = 7", { a: 1, b: 7 }],
    ["a name that is a string", "export { a as 'x-y' }\nconst a = 1", { "x-y": 1 }],
  ];
  it.each(cases)("%s", async (_name, source, expected) => {
    expect(await namespaceOf(source, { "dep.mjs": "export default 8; export const q = 9" })).toEqual(expected);
  });

  it("classes", async () => {
    const m = await namespaceOf("export { A, B as C }\nclass A { static x = 1 }\nexport default class B extends A {}");
    expect(m.A.x).toBe(1);
    expect(m.C).toBe(m.default);
    expect(Object.getPrototypeOf(m.C)).toBe(m.A);
  });

  it("between a declaration and its value", async () => {
    expect(await namespaceOf("let a\nexport { a }\na = 5")).toEqual({ a: 5 });
  });

  it("in a circular import", async () => {
    const m = await namespaceOf(
      "export { f, a, seen }\nimport { g, later } from './b.mjs'\nconst a = 2\nfunction f() { return 1 }\nconst seen = [g, later()]",
      { "b.mjs": "export { g, later }\nimport { f, a } from './m.mjs'\nconst g = f() + 1\nfunction later() { return typeof a }" },
    );
    expect(m.a).toBe(2);
    expect(m.seen[0]).toBe(2);
  });

  it("in a module that has its own Object", async () => {
    expect(await namespaceOf("export { a, Object }\nlet a = 1\na = 2\nconst Object = 3")).toEqual({ a: 2, Object: 3 });
  });

  it("in a vm module", async () => {
    const m = new SourceTextModule("export { a, b }\nconst a = 1\nlet b = a\nb = 2");
    await m.link((() => {}) as never);
    await m.evaluate();
    expect({ ...(m.namespace as object) }).toEqual({ a: 1, b: 2 });
  });
});

describe("export { ... } after what it exports", () => {
  it("stays a plain assignment", () => {
    const out = esmToCjs("const a = 1; let b = 2; var c = 3; class D {}\nfunction f() {}\nexport { a, b, c, D, f };\nexport default a;");
    expect(out).toContain("exports.a = a; exports.b = b; exports.c = c; exports.D = D; exports.f = f;");
    expect(out).not.toContain("defineProperty");
  });

  it("keeps every statement on its line", () => {
    const source = "export {\n  a,\n  b,\n}\nconst a = [\n  1,\n]\nlet b = 2\nlast()";
    expect(esmToCjs(source).split("\n").findIndex((line) => line === "last()")).toBe(8);
  });
});

describe("names that are strings", () => {
  it("are imported, exported and passed on", async () => {
    const m = await namespaceOf(
      "import { 'x-y' as a } from './dep.mjs'\nexport { 'x-y' as 'z z' } from './dep.mjs'\nexport { a as 'module.exports' }",
      { "dep.mjs": "const q = 1\nexport { q as 'x-y' }" },
    );
    expect(m).toEqual({ "z z": 1, "module.exports": 1 });
  });
});
