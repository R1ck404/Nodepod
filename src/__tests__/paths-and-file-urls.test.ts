import * as nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as url from "../polyfills/url";
import * as path from "../polyfills/path";
import { MemoryVolume } from "../memory-volume";
import { safeJoin } from "../packages/archive-extractor";
import { discoverWorkspaces } from "../packages/workspace";
import { ScriptEngine } from "../script-engine";
import { resolvePath } from "../shell/shell-helpers";

// deterministic pseudo-random
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    return s / 4294967296;
  };
}

const PARTS = ["a", "b", ".", "..", "", ".hidden", "..x", "x..", "...", "c.txt", "d.tar.gz", "é", "a b"];
const KINDS = {
  posix: { separators: ["/", "/", "//"], roots: ["", "", "/"], cwd: "/work/dir" },
  win32: {
    separators: ["/", "\\", "\\\\"],
    roots: ["", "", "\\", "C:\\", "d:/", "\\\\server\\share\\"],
    cwd: "C:\\work\\dir",
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("path", () => {
  it.each(["posix", "win32"] as const)("gives what Node's %s paths do", (kind) => {
    const next = rng(3);
    const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)];
    const { separators, roots, cwd } = KINDS[kind];
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const random = (): string => {
      let text = pick(roots);
      const count = Math.floor(next() * 6);
      for (let i = 0; i < count; i++) text += (i ? pick(separators) : "") + pick(PARTS);
      return text + (next() < 0.25 ? pick(separators) : "");
    };
    const mine = path[kind];
    const node = nodePath[kind];
    for (let i = 0; i < 4000; i++) {
      const [a, b, c] = [random(), random(), random()];
      expect(mine.normalize(a)).toBe(node.normalize(a));
      expect(mine.join(a, b, c)).toBe(node.join(a, b, c));
      expect(mine.resolve(a, b)).toBe(node.resolve(a, b));
      expect(mine.relative(a, b)).toBe(node.relative(a, b));
      expect(mine.dirname(a)).toBe(node.dirname(a));
      expect(mine.basename(a)).toBe(node.basename(a));
      expect(mine.basename(a, ".txt")).toBe(node.basename(a, ".txt"));
      expect(mine.extname(a)).toBe(node.extname(a));
      expect(mine.isAbsolute(a)).toBe(node.isAbsolute(a));
      expect(mine.parse(a)).toEqual(node.parse(a));
      expect(mine.format(node.parse(a))).toBe(node.format(node.parse(a)));
    }
  });

  it("only takes strings", () => {
    expect(() => path.join("a", undefined as never)).toThrow(
      expect.objectContaining({
        code: "ERR_INVALID_ARG_TYPE",
        message: 'The "path" argument must be of type string. Received undefined',
      }),
    );
    expect(() => path.resolve(1 as never)).toThrow('The "paths[0]" argument must be of type string.');
  });

  it("is one object under all its names", () => {
    const { exports } = new ScriptEngine(new MemoryVolume()).execute(
      `const path = require("path");
       module.exports = [
         require("path/posix") === path, path.posix === path, path.win32.posix === path,
         require("path/win32") === path.win32, path.win32.win32 === path.win32, path.win32.join("a", "..", "b/c"),
       ];`,
      "/app/a.js",
    );
    expect(exports).toEqual([true, true, true, true, true, "b\\c"]);
  });
});

describe("names with a slash at the end", () => {
  it("are found as modules", () => {
    const volume = new MemoryVolume();
    volume.writeFileSync("/app/node_modules/punycode/package.json", '{"main":"./lib/"}');
    volume.writeFileSync("/app/node_modules/punycode/lib/index.js", "module.exports = __filename;");
    volume.writeFileSync("/app/node_modules/other/index.js", "module.exports = __filename;");
    const { exports } = new ScriptEngine(volume).execute(
      `module.exports = [require("punycode/"), require("other/"), require("other")];`,
      "/app/a.js",
    );
    expect(exports).toEqual([
      "/app/node_modules/punycode/lib/index.js",
      "/app/node_modules/other/index.js",
      "/app/node_modules/other/index.js",
    ]);
  });

  it("lose it where a path is a key", () => {
    expect(safeJoin("/app/pkg/", "lib/")).toBe("/app/pkg/lib");
    expect(safeJoin("/app/pkg", "./")).toBe("/app/pkg");
    expect(resolvePath("dir/", "/app")).toBe("/app/dir");
    expect(resolvePath("/dir//", "/app")).toBe("/dir");
    expect(resolvePath("/", "/app")).toBe("/");
    const volume = new MemoryVolume();
    volume.writeFileSync("/app/package.json", '{"name":"root","workspaces":["packages/*"]}');
    volume.writeFileSync("/app/packages/a/package.json", '{"name":"a","version":"1.0.0"}');
    expect(discoverWorkspaces(volume, "/app/").packages.map((found) => found.root)).toEqual(["/app/packages/a"]);
  });
});

describe("file URLs", () => {
  it("come from any path", () => {
    const href = (name: string, windows?: boolean): string => url.pathToFileURL(name, { windows }).href;
    expect(href("/a b/c%d#e?f.js")).toBe("file:///a%20b/c%25d%23e%3Ff.js");
    expect(href("/é/\u{1F600}\n")).toBe("file:///%C3%A9/%F0%9F%98%80%0A");
    expect(href("/a\\b/[id]/")).toBe("file:///a%5Cb/%5Bid%5D/");
    expect(href("/a/../b/@scope/x+y,z;k=v")).toBe("file:///b/@scope/x+y,z;k=v");
    expect(href("C:\\dir\\a b\\", true)).toBe("file:///C:/dir/a%20b/");
    expect(href("\\\\server\\share\\x", true)).toBe("file://server/share/x");
    expect(() => url.pathToFileURL(undefined as never)).toThrow(
      'The "path" argument must be of type string. Received undefined',
    );
    for (const name of ["/a b/c%d#e?f.js", "/é/\u{1F600}\n", "/a\\b/[id]/", "/%2F"]) {
      expect(url.fileURLToPath(url.pathToFileURL(name))).toBe(name);
    }
  });

  it("become a path only when they can", () => {
    const code = (read: () => unknown): string | undefined => {
      try {
        return `no error: ${read()}`;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    expect(url.fileURLToPath("file:///C:/a%20b", { windows: true })).toBe("C:\\a b");
    expect(url.fileURLToPath("file://server/share", { windows: true })).toBe("\\\\server\\share");
    expect(url.fileURLToPath("file://localhost/a")).toBe("/a");
    expect(code(() => url.fileURLToPath("file://server/share"))).toBe("ERR_INVALID_FILE_URL_HOST");
    expect(code(() => url.fileURLToPath("file:///a%2Fb"))).toBe("ERR_INVALID_FILE_URL_PATH");
    expect(code(() => url.fileURLToPath("file:///a%5Cb"))).toBe("no error: /a\\b");
    expect(code(() => url.fileURLToPath("file:///a", { windows: true }))).toBe("ERR_INVALID_FILE_URL_PATH");
    expect(code(() => url.fileURLToPath("/a/b"))).toBe("ERR_INVALID_URL");
    expect(code(() => url.fileURLToPath({} as never))).toBe("ERR_INVALID_ARG_TYPE");
    expect([...url.fileURLToPathBuffer("file:///a%ff")]).toEqual([0x2f, 0x61, 0xff]);
  });
});

describe("the URL class", () => {
  const run = (code: string): unknown => new ScriptEngine(new MemoryVolume()).execute(code, "/app/a.js").exports;

  it("is the same one everywhere and can be extended", () => {
    expect(
      run(`
        const url = require("url");
        class Mine extends URL { get short() { return this.host; } }
        const mine = new Mine("http://a.b/c");
        module.exports = [
          url.URL === URL, new URL("http://a").constructor === URL, new URL("http://a") instanceof url.URL,
          url.pathToFileURL("/x") instanceof URL, mine instanceof Mine, mine.short, URL.name,
          URL.canParse("/a"), URL.canParse("/a", "http://b"), URL.parse("nope"), URL.parse("/a", "http://b").href,
        ];
      `),
    ).toEqual([true, true, true, true, true, "a.b", "URL", false, true, null, "http://b/a"]);
  });

  it("fails as Node's does", () => {
    const failure = (args: string): unknown =>
      run(`try { new URL(${args}) } catch (e) { module.exports = [e.name, e.code, e.message, e.input, e.base] }`);
    expect(failure(`"nope"`)).toEqual(["TypeError", "ERR_INVALID_URL", "Invalid URL", "nope", undefined]);
    expect(failure(`"/a", "b"`)).toEqual(["TypeError", "ERR_INVALID_URL", "Invalid URL", "/a", "b"]);
    expect(failure(``)).toEqual([
      "TypeError", "ERR_MISSING_ARGS", 'The "url" argument must be specified', undefined, undefined,
    ]);
  });

  it("reads file: URLs without slashes as Node does", () => {
    expect(new url.URL("file:/home/a").href).toBe("file:///home/a");
    expect(new url.URL("file:b", "file:///home/a").href).toBe("file:///home/b");
  });
});
