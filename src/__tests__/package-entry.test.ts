// Which file of a package is loaded: Node knows "exports", "main" and index.js, and "imports" for the names with a
// "#". The entries for browsers and bundlers are only for packages that have nothing else.

import { describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";

type Files = Record<string, string | object>;

/** Runs a program next to one installed package, and gives what it exports. */
async function load(manifest: object, files: Files, program = `module.exports = require("pkg");`, extension = "cjs") {
  const vol = new MemoryVolume();
  const write = (path: string, content: string | object) => {
    vol.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    vol.writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  };
  write("/app/node_modules/pkg/package.json", { name: "pkg", version: "1.0.0", ...manifest });
  for (const [name, content] of Object.entries(files)) {
    write(name.startsWith("/") ? name : `/app/node_modules/pkg/${name}`, content);
  }
  write(`/app/index.${extension}`, program);
  const engine = new ScriptEngine(vol, { cwd: "/app" });
  return (await engine.runFileTLA(`/app/index.${extension}`)).exports as any;
}

const from = (name: string) => `module.exports = { from: "${name}" };`;

describe("the entry of a package", () => {
  it('is "main", also when there is a file for browsers', async () => {
    const manifest = { main: "./node", browser: "./browser.js" };
    const files = { "node.js": from("main"), "browser.js": from("browser") };
    expect(await load(manifest, files)).toEqual({ from: "main" });
  });

  it('is "main" for an import too, not the "module" of bundlers', async () => {
    const manifest = { main: "lib/index.js", module: "es/index.js" };
    const files = { "lib/index.js": from("main"), "es/index.js": `export const from = "module";` };
    const program = `import { from } from "pkg"; export { from };`;
    expect((await load(manifest, files, program, "mjs")).from).toBe("main");
    expect(await load(manifest, files)).toEqual({ from: "main" });
  });

  it("isn't replaced by the map for browsers", async () => {
    const manifest = { main: "./node.js", browser: { "./node.js": "./browser.js", "./other.js": false } };
    const files = { "node.js": from("main"), "browser.js": from("browser"), "other.js": from("other") };
    expect(await load(manifest, files)).toEqual({ from: "main" });
    expect(await load(manifest, files, `module.exports = require("pkg/other");`)).toEqual({ from: "other" });
  });

  it('is index.js without a "main", or when "main" names nothing', async () => {
    const files = { "index.js": from("index"), "browser.js": from("browser") };
    expect(await load({ browser: "./browser.js" }, files)).toEqual({ from: "index" });
    expect(await load({ main: "./gone.js", browser: "./browser.js" }, files)).toEqual({ from: "index" });
  });

  it("is what bundlers or browsers would take when there is nothing for Node", async () => {
    expect((await load({ module: "es.js" }, { "es.js": `export const from = "module";` })).from).toBe("module");
    expect(await load({ main: "gone.js", browser: "b.js" }, { "b.js": from("browser") })).toEqual({ from: "browser" });
  });

  it('follows the "node" condition of "exports"', async () => {
    const manifest = { exports: { browser: "./browser.js", node: "./node.js", default: "./default.js" } };
    const files = { "node.js": from("node"), "browser.js": from("browser"), "default.js": from("default") };
    expect(await load(manifest, files)).toEqual({ from: "node" });
  });
});

describe("a path without an extension", () => {
  const files = {
    "schema.js": from("file"),
    "schema/index.js": from("directory"),
    "schema/inside.js": `module.exports = [require("."), require("./"), require(".."), require("../schema")].map((x) => x.from);`,
    "index.js": from("index"),
    "lib.js/index.js": from("a directory with a dot"),
    "nested/package.json": { main: "../parts" },
    "parts/index.js": from("the directory main names"),
  };

  it("is the file before the directory", async () => {
    expect(await load({}, files, `module.exports = require("pkg/schema");`)).toEqual({ from: "file" });
    expect(await load({}, files, `module.exports = require("./node_modules/pkg/schema");`)).toEqual({ from: "file" });
    expect(await load({}, files, `module.exports = require("./node_modules/pkg/schema/");`)).toEqual({ from: "directory" });
    expect(await load({}, files, `module.exports = require("pkg/schema/inside");`)).toEqual(["directory", "directory", "index", "file"]);
  });

  it("is never a directory with the name of a file", async () => {
    expect(await load({}, files, `try { require("pkg/lib"); } catch (error) { module.exports = error.code; }`)).toBe("MODULE_NOT_FOUND");
  });

  it('can have a package.json whose "main" is a directory', async () => {
    expect(await load({}, files, `module.exports = require("pkg/nested");`)).toEqual({ from: "the directory main names" });
  });
});

describe('the "imports" of a package', () => {
  const program = `module.exports = require("#x");`;
  const files = { "node.js": from("node"), "browser.js": from("browser"), "default.js": from("default"), "index.js": program };

  it("gives what is for Node", async () => {
    expect(await load({ imports: { "#x": { node: "./node.js", default: "./browser.js" } } }, files)).toEqual({ from: "node" });
    expect(await load({ imports: { "#x": { browser: "./browser.js", default: "./default.js" } } }, files)).toEqual({ from: "default" });
    expect(await load({ imports: { "#x": { browser: "./browser.js" } } }, files)).toEqual({ from: "browser" });
  });

  it("tells import and require apart", async () => {
    const manifest = { type: "module", main: "index.js", imports: { "#x": { require: "./x.cjs", import: "./x.js" } } };
    const both = {
      "x.js": `export const from = "import";`,
      "x.cjs": from("require"),
      "index.js": `import { createRequire } from "node:module"; import * as x from "#x";
        export const imported = x.from; export const required = createRequire(import.meta.url)("#x").from;`,
    };
    const result = await load(manifest, both, `import * as p from "pkg"; export const r = [p.imported, p.required];`, "mjs");
    expect(result.r).toEqual(["import", "require"]);
  });

  it("can name another package, or a module of Node", async () => {
    const other = {
      "index.js": `module.exports = [require("#dep").from, require("#path").posix.sep, require("#sub/deep").from];`,
      "/app/node_modules/dep/package.json": { name: "dep", main: "main.js" },
      "/app/node_modules/dep/main.js": from("dep"),
      "/app/node_modules/dep/deep.js": from("deep"),
    };
    const imports = { "#dep": "dep", "#path": { node: "node:path", default: "./path.js" }, "#sub/*": "dep/*.js" };
    expect(await load({ imports }, other)).toEqual(["dep", "/", "deep"]);
  });
});
