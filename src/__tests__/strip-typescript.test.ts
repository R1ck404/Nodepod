import { describe, it, expect } from "vitest";
import { stripTypeScript, isTypeScriptFile } from "../strip-typescript";
import { ScriptEngine } from "../script-engine";
import { MemoryVolume } from "../memory-volume";

function assertParsesAsScript(code: string): void {
  const body = code
    .replace(/^\s*import\s+[^;]+;/gm, "")
    .replace(/^\s*export\s+\{[^}]*\}\s*;?/gm, "")
    .replace(/^\s*export\s+default\s+/gm, "")
    .replace(/^\s*export\s+/gm, "");
  expect(() => {
    new Function(`"use strict"; return (async () => {\n${body}\n});`);
  }).not.toThrow();
}

describe("isTypeScriptFile", () => {
  it("detects ts/tsx/mts/cts extensions", () => {
    expect(isTypeScriptFile("/a.ts")).toBe(true);
    expect(isTypeScriptFile("/a.tsx")).toBe(true);
    expect(isTypeScriptFile("/a.mts")).toBe(true);
    expect(isTypeScriptFile("/a.cts")).toBe(true);
    expect(isTypeScriptFile("/a.js")).toBe(false);
  });

  it("detects Vite lang.ts query params", () => {
    expect(isTypeScriptFile("/App.vue?type=script&lang.ts")).toBe(true);
    expect(isTypeScriptFile("/App.vue?lang=tsx")).toBe(true);
  });
});

describe("stripTypeScript", () => {
  it("strips inline object generics with optional props (the Unexpected token '?' bug)", () => {
    const src = `
export async function PATCH(ctx: ApiContext) {
  const body = await ctx.readJson<{ value?: string | null }>();
  return body.value ?? null;
}
`;
    const out = stripTypeScript(src, "/cells/[rowId].[columnId].ts");
    expect(out).not.toContain("value?:");
    expect(out).not.toContain("<{");
    expect(out).toMatch(/readJson +\(\)/);
    expect(out).toContain("?? null");
    assertParsesAsScript(out);
  });

  it("strips nested object generics and named utility generics", () => {
    const out = stripTypeScript(
      `
const a = await readJson<{ value?: string | null; meta?: { ok?: boolean } }>();
const b = Promise.resolve<number>(1);
const c = new Map<string, number>();
`,
      "g.ts",
    );
    expect(out).not.toContain("value?:");
    expect(out).not.toContain("ok?:");
    expect(out).toMatch(/readJson +\(\)/);
    expect(out).toMatch(/Promise\.resolve +\(1\)/);
    assertParsesAsScript(out);
  });

  it("removes import type", () => {
    const out = stripTypeScript(
      `import type { Foo } from "./x";\nimport { bar } from "./y";\nconst a = bar;`,
      "a.ts",
    );
    expect(out).not.toMatch(/import\s+type/);
    expect(out).toContain('import { bar } from "./y"');
  });

  it("emits runtime enums", () => {
    const out = stripTypeScript(
      `enum Color { Red = 1, Green }\nconst c = Color.Green;`,
      "e.ts",
    );
    expect(out).toContain("Color");
    expect(out).toContain("Green");
    assertParsesAsScript(out);
  });

  it("strips satisfies and as casts", () => {
    const out = stripTypeScript(
      `const x = { a: 1 } satisfies Record<string, number>;\nconst y = z as Foo;`,
      "s.ts",
    );
    expect(out).not.toContain("satisfies");
    expect(out).not.toMatch(/\sas\s+Foo/);
    assertParsesAsScript(out);
  });

  it("preserves ?? and ?. while stripping non-null and casts", () => {
    const out = stripTypeScript(
      `const v = obj?.method?.(a as number) ?? y!.z!;`,
      "p.ts",
    );
    expect(out).toContain("?.");
    expect(out).toContain("??");
    expect(out).not.toContain(" as ");
    assertParsesAsScript(out);
  });

  it("does not strip numeric comparisons", () => {
    const out = stripTypeScript(`const ok = a < b && b > c;`, "cmp.ts");
    expect(out).toContain("a < b");
    expect(out).toContain("b > c");
  });

  it("strips a typical API route (timed in bench/strip-typescript.bench.ts)", () => {
    const src = `
import type { ApiContext } from "./http";
export async function PATCH(ctx: ApiContext) {
  const body = await ctx.readJson<{ value?: string | null }>();
  return body.value ?? null;
}
`.repeat(20);
    const out = stripTypeScript(src, "cells.ts");
    expect(out).not.toContain("ApiContext");
    expect(out).not.toContain("readJson<");
    expect(out).toContain("body.value ?? null");
    assertParsesAsScript(out);
  });
});

/** The output with its spaces taken together. */
const strip = (source: string, file = "a.ts"): string =>
  stripTypeScript(source, file).replace(/\s+/g, " ").trim();

/** What the code leaves in `out` once its types are gone. */
function run(source: string): any {
  const js = stripTypeScript(source, "a.ts").replace(/^export (?!default)/gm, "");
  return new Function(`"use strict"; let out;\n${js}\nreturn out;`)();
}

describe("stripTypeScript: syntax", () => {
  const cases: Array<[name: string, source: string, expected: string]> = [
    ["annotations", "let a: string, b!: number; const c: () => void = f;", "let a , b ; const c = f;"],
    ["a function type that returns a union", "let a: (b: c) => d | e = f", "let a = f"],
    ["a conditional type", "type A<T> = T extends (infer U extends string)[] ? U : never; b()", "b()"],
    ["a mapped type", "type A = { readonly [K in keyof B]-?: B[K] };\nb()", "b()"],
    ["a template literal type", "let a: `x${B<'}'>}` = c", "let a = c"],
    ["parameters", "function f(this: A, a?: B, { c }: D = {}, ...e: F[]): asserts a is B {}", "function f( a , { c } = {}, ...e ) {}"],
    ["overloads", "function f(a: A): B;\nfunction f(a: any) {}", "function f(a ) {}"],
    ["type arguments of a call", "f<A, B<C>>(d); new M<A>; g<A>`x`", "f (d); new M ; g `x`"],
    ["comparisons", "f(a < b, c > d); x = a < b || c >> d", "f(a < b, c > d); x = a < b || c >> d"],
    ["assertions", "a = b as C as D; e = <F>g; h = i!.j![0]!; k = l satisfies M", "a = b ; e = g; h = i .j [0] ; k = l"],
    ["as const", "a = { b: 1 } as const", "a = { b: 1 }"],
    ["a generic arrow function", "f = <T,>(a: T): a is B => a; g = async <T>(a: T) => a", "f = (a ) => a; g = async (a ) => a"],
    ["an arrow function in a condition", "a ? (b) : c => d; a ? (b): c => d : e", "a ? (b) : c => d; a ? (b) => d : e"],
    ["names that are words of TypeScript", "type = 1; declare(a); namespace.b = abstract; let as = of as any", "type = 1; declare(a); namespace.b = abstract; let as = of"],
    ["a class", "abstract class A<T> extends B<T> implements C, D { private readonly a?: T; declare b: T; static c = 1; abstract d(): void; [k: string]: any; public async e?<U>(f: U): Promise<U> { return f } }", "class A extends B { a ; static c = 1; async e (f ) { return f } }"],
    ["a class with members named like modifiers", "class A { static = 1; readonly() {} private; get = 2; declare?: B }", "class A { static = 1; readonly() {} private; get = 2; declare }"],
    ["types and declarations", "interface A extends B<C> { d: E }\ndeclare const f: G;\ndeclare global { var h: I }\ndeclare module 'j' { export = k }\nl()", "l()"],
    ["imports of types", "import type A from 'a';\nimport { type B, c, type D as E } from 'b';\nimport { type F } from 'c'", "import { c, } from 'b';"],
    ["an import called type", "import type from 'a'; import type, { b } from 'c'", "import type from 'a'; import type, { b } from 'c'"],
    ["exports of types", "export type { A } from 'a'; export type * from 'b'; export { type B, c }; export type D = 1; export interface E {}", "export { c };"],
    ["exports of a local type", "interface A {}\nimport type { B } from 'b'\ntype C = 1; const C = 2\nexport { A, B, C }\nexport default A;", "const C = 2 export { C } ;"],
    ["CommonJS imports and exports", "import a = require('a');\nexport = a;", "var a = require('a'); module.exports = a;"],
    ["regular expressions", "a = /<b>'/.test(c as string); d = e / f / g; h = i<j> / k", "a = /<b>'/.test(c ); d = e / f / g; h = i / k"],
    ["a type in a template", "a = `${b as string}${`${c!}`}`", "a = `${b }${`${c }`}`"],
  ];
  it.each(cases)("%s", (_name, source, expected) => {
    expect(strip(source)).toBe(expected);
  });

  it("keeps JSX in .tsx files", () => {
    expect(strip("const a = <T,>(b: T) => <C<T> d={b as E}>it's {f!} <g/></C>", "a.tsx")).toBe(
      "const a = (b ) => <C d={b }>it's {f } <g/></C>",
    );
  });

  it("leaves JavaScript as it is", () => {
    const source = "#!/usr/bin/env node\nlabel: for (const a of b) { if (a < c && d > (e)) continue label }\nx = y ? (z) : w\nclass A { static #b = 1; 'c' = 2; *[d]() {} }\n";
    expect(stripTypeScript(source, "a.ts")).toBe(source);
  });

  it("keeps every token on its line and column", () => {
    const source = "let a: {\r\n  b: string\r\n} = c as D; d<E>(f!)\n/* é */ let g: H = i";
    const out = stripTypeScript(source, "a.ts");
    const at = (text: string, part: string) => {
      const before = text.slice(0, text.indexOf(part)).split("\n");
      return [before.length, before[before.length - 1].length];
    };
    for (const part of ["= c", "d", "(f", "= i"]) expect(at(out, part)).toEqual(at(source, part));
  });

  it("keeps statements apart when a type between them goes", () => {
    expect(run("const a = [1, 2]\ntype B = 1\n;[3].forEach((c) => (out = a.length + c))")).toBe(5);
    expect(run("let a = 1\ninterface B {}\n(() => { out = a })()")).toBe(1);
    expect(run("let a = 1 as any as number\n;(out = a)")).toBe(1);
    expect(run("function f() { return <\nany\n>{ a: 1 } }\nout = f().a")).toBe(1);
    expect(run("const f = (a: number): {\n  b: number\n} => ({ b: a })\nout = f(2).b")).toBe(2);
    expect(run("if (false) type A = 1\nout = 1")).toBe(1);
  });

  it("leaves what isn't valid for the parser to report", () => {
    for (const source of ["let a: = 1", "class {", "f<", "a = (b", "`${", "let a: { b", "enum A { 1 +", "x = ".repeat(9) + "("]) {
      expect(stripTypeScript(source, "a.ts").split("\n")).toHaveLength(1);
    }
    expect(() => new Function(stripTypeScript("let a: string = ;", "a.ts"))).toThrow(SyntaxError);
  });

  it("takes time in proportion to the source", () => {
    // each of these took seconds, or longer than anyone waits, when it did not
    const sources = [
      "x = a < b\n".repeat(20000),
      "x = " + "a < ".repeat(20000) + "b",
      "const a = <any>b as C<D>; ".repeat(20000),
      "x = " + "a ? (b) : c => (d) ? ".repeat(40) + "1" + " : 2".repeat(40),
    ];
    const start = performance.now();
    for (const source of sources) stripTypeScript(source, "a.ts");
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe("stripTypeScript: code it generates", () => {
  it("enums", () => {
    expect(run("enum A { B, C = 5, D, 'e-f', G = C | 8, H = 'h', I = `i`.length, J }\nout = A")).toEqual({
      B: 0, C: 5, D: 6, "e-f": 7, G: 13, H: "h", I: 1, J: 2,
      0: "B", 5: "C", 6: "D", 7: "e-f", 13: "G", 1: "I", 2: "J",
    });
    // a member with the enum's name, and a second enum with the first one's members
    expect(run("const enum A { A = 3, B = A }\nenum A { C = B + 1, B = 9 }\nout = A")).toEqual({
      A: 3, B: 9, C: 4, 3: "B", 4: "C", 9: "B",
    });
  });

  it("namespaces", () => {
    expect(
      run(`
        namespace A.B { export const a = 1; export let b = 2; export function set() { b = 3 } const c = 4; export type D = 1 }
        namespace A { export class A {} export enum E { F } export const g = B.a }
        namespace A { export const h = g + E.F }
        namespace OnlyTypes { export type A = 1 }
        import Alias = A.B; import Gone = OnlyTypes.A;
        Alias.set();
        out = [A.B.a, A.B.b, 'c' in A.B, A.h, new A.A() instanceof A.A, typeof OnlyTypes, Gone];
      `),
    ).toEqual([1, 3, false, 1, true, "undefined", undefined]);
  });

  it("a namespace that adds to a function", () => {
    expect(run("function f() { return 1 }\nf.a = function () { return 2 }\nnamespace f { export const b = 3 }\nout = [f(), f.a(), f.b]")).toEqual([1, 2, 3]);
  });

  it("parameter properties", () => {
    expect(
      run(`
        class A { constructor(public a: number, private readonly b = a + 1, c?: string) {} get sum() { return this.a + this.b } }
        class B extends A { d = this.a; constructor(override a: number, protected e: string) { super(a); this.e += '!' } f() { return this.e } }
        const b = new B(1, 'x');
        out = [new A(2).sum, b.sum, b.d, b.f(), 'c' in b];
      `),
    ).toEqual([5, 3, 1, "x!", false]);
  });
});

describe("stripTypeScript via ScriptEngine", () => {
  it("executes the databases cells PATCH pattern without Unexpected token '?'", () => {
    const vol = new MemoryVolume();
    vol.mkdirSync("/app", { recursive: true });
    vol.writeFileSync(
      "/app/cells.ts",
      `
export async function PATCH(ctx: any) {
  const body = await ctx.readJson<{ value?: string | null }>();
  return body.value ?? null;
}
`,
    );

    const engine = new ScriptEngine(vol, { cwd: "/app" });
    const { exports } = engine.runFile("/app/cells.ts") as {
      exports: { PATCH: (ctx: any) => Promise<unknown> };
    };
    expect(typeof exports.PATCH).toBe("function");
  });

  it("runs mixed modern TS features used by API routes", async () => {
    const vol = new MemoryVolume();
    vol.mkdirSync("/app", { recursive: true });
    vol.writeFileSync(
      "/app/mixed.ts",
      `
enum Kind { A = 1, B }

export async function run(input: string, opts?: { flag?: boolean }) {
  const body = await Promise.resolve<{ value?: string }>({ value: input });
  const kind: Kind = Kind.B;
  const name = (undefined as any)?.name ?? "anon";
  return { body, kind, name, flag: opts?.flag ?? false };
}
`,
    );

    const logs: string[] = [];
    const engine = new ScriptEngine(vol, {
      cwd: "/app",
      onConsole: (_m, args) => logs.push(args.map(String).join(" ")),
    });
    const { exports } = (await engine.runFileTLA("/app/mixed.ts")) as {
      exports: { run: (input: string, opts?: { flag?: boolean }) => any };
    };

    const result = await exports.run("hello", { flag: true });
    expect(result).toEqual({
      body: { value: "hello" },
      kind: 2,
      name: "anon",
      flag: true,
    });
  });
});
