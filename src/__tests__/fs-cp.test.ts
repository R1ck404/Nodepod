import { describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { buildFileSystemBridge } from "../polyfills/fs";

function setUp() {
  const volume = new MemoryVolume();
  const fs = buildFileSystemBridge(volume, () => "/w") as any;
  fs.mkdirSync("/w/a/b", { recursive: true });
  fs.writeFileSync("a/f", "in a");
  fs.writeFileSync("a/b/g", "in b");
  fs.writeFileSync("f", "f");
  return fs;
}

const text = (fs: any, path: string) => fs.readFileSync(path, "utf8");

describe("fs.cp", () => {
  it.each([
    ["a directory into itself", "ERR_FS_CP_EINVAL", ["a", "a/b/c", { recursive: true }]],
    ["a directory into itself by a link", "ERR_FS_CP_EINVAL", ["a", "link/c", { recursive: true }]],
    ["something to itself", "ERR_FS_CP_EINVAL", ["a/f", "a/f"]],
    ["a directory over a file", "ERR_FS_CP_DIR_TO_NON_DIR", ["a", "f", { recursive: true }]],
    ["a file over a directory", "ERR_FS_CP_NON_DIR_TO_DIR", ["f", "a"]],
    ["a directory without being asked to", "ERR_FS_EISDIR", ["a", "x"]],
    ["what is there", "ERR_FS_CP_EEXIST", ["f", "a/f", { force: false, errorOnExist: true }]],
    ["what isn't there", "ENOENT", ["no", "x"]],
    ["with options that exclude each other", "ERR_INCOMPATIBLE_OPTION_PAIR", ["f", "x", { dereference: true, verbatimSymlinks: true }]],
    ["with an option of another type", "ERR_INVALID_ARG_TYPE", ["f", "x", { recursive: 1 }]],
  ])("doesn't copy %s", async (_name, code, args) => {
    const fs = setUp();
    fs.symlinkSync("a/b", "link");
    expect(() => fs.cpSync(...args)).toThrow(expect.objectContaining({ code }));
    await expect(fs.promises.cp(...args)).rejects.toMatchObject({ code });
    expect(fs.readdirSync(".").sort()).toEqual(["a", "f", "link"]);
    expect(fs.readdirSync("a").sort()).toEqual(["b", "f"]);
    expect(text(fs, "a/f")).toBe("in a");
  });

  it("says what is wrong as Node does", () => {
    const fs = setUp();
    expect(() => fs.cpSync("f", "a")).toThrow(expect.objectContaining({
      name: "SystemError",
      message: "Cannot overwrite directory with non-directory: cp returned ENOTDIR (cannot overwrite directory a with non-directory f) a",
      info: { code: "ENOTDIR", errno: 20, message: "cannot overwrite directory a with non-directory f", path: "a", syscall: "cp" },
      errno: 20,
      path: "a",
      syscall: "cp",
    }));
  });

  it("leaves what is there without force", () => {
    const fs = setUp();
    fs.cpSync("f", "a/f", { force: false });
    expect(text(fs, "a/f")).toBe("in a");
    fs.cpSync("f", "a/f");
    expect(text(fs, "a/f")).toBe("f");
  });

  it("copies into a directory that exists, twice", () => {
    const fs = setUp();
    fs.symlinkSync("b", "a/link");
    fs.mkdirSync("x/b", { recursive: true });
    fs.writeFileSync("x/b/own", "");
    fs.cpSync("a", "x", { recursive: true });
    fs.cpSync("a", "x", { recursive: true });
    expect(fs.readdirSync("x").sort()).toEqual(["b", "f", "link"]);
    expect(fs.readdirSync("x/b").sort()).toEqual(["g", "own"]);
    expect(fs.readlinkSync("x/link")).toBe("/w/a/b");
  });

  it("asks the filter with the paths as they were given", () => {
    const fs = setUp();
    const asked: string[] = [];
    fs.cpSync("a", "x/y", {
      recursive: true,
      filter: (src: string, dest: string) => {
        asked.push(`${src} ${dest}`);
        return src !== "a/b";
      },
    });
    expect(asked.sort()).toEqual(["a x/y", "a/b x/y/b", "a/f x/y/f"]);
    expect(fs.readdirSync("x/y")).toEqual(["f"]);
  });

  it("waits for a filter that takes its time", async () => {
    const fs = setUp();
    const filter = async (src: string) => !src.endsWith("f");
    await fs.promises.cp("a", "x", { recursive: true, filter });
    expect(fs.readdirSync("x")).toEqual(["b"]);

    const error = await new Promise((resolve) => fs.cp("a", "y", { recursive: true, filter }, resolve));
    expect(error).toBeNull();
    expect(fs.readdirSync("y")).toEqual(["b"]);

    expect(() => fs.cpSync("a", "z", { recursive: true, filter })).toThrow(expect.objectContaining({ code: "ERR_INVALID_RETURN_VALUE" }));
    expect(fs.existsSync("z")).toBe(false);
  });

  it("calls back with what went wrong", async () => {
    const fs = setUp();
    expect(await new Promise((resolve) => fs.cp("no", "x", resolve))).toMatchObject({ code: "ENOENT", syscall: "lstat" });
    expect(() => fs.cp("f", "x")).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => fs.cp("f", "x", { force: 1 }, () => {})).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
  });

  it("keeps the mode, and the times if it's asked to", () => {
    const fs = setUp();
    fs.chmodSync("a/b", 0o700);
    fs.chmodSync("a/f", 0o755);
    fs.utimesSync("a/f", 5, 6);
    fs.cpSync("a", "x", { recursive: true, preserveTimestamps: true });
    expect(fs.statSync("x/b").mode & 0o777).toBe(0o700);
    expect(fs.statSync("x/f")).toMatchObject({ mode: 0o100755, mtimeMs: 6000 });
  });
});
