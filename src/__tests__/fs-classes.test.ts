import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { buildFileSystemBridge } from "../polyfills/fs";
import constants from "../polyfills/constants";
import os from "../polyfills/os";

function makeFs() {
  const vol = new MemoryVolume();
  const fs = buildFileSystemBridge(vol) as any;
  fs.mkdirSync("/d/sub", { recursive: true });
  fs.writeFileSync("/d/a", "hello");
  return fs;
}

const call = (run: (done: (...args: unknown[]) => void) => void) =>
  new Promise<any[]>((resolve) => run((...args) => resolve(args)));

describe("fs.copyFile", () => {
  it("copies later, with or without a mode", async () => {
    const fs = makeFs();
    let early = true;
    const copied = call((done) => fs.copyFile("/d/a", "/d/b", (...args: unknown[]) => done(...args, early)));
    early = false;
    expect(await copied).toEqual([null, false]);
    expect(fs.readFileSync("/d/b", "utf8")).toBe("hello");
    expect(await call((done) => fs.copyFile("/d/a", "/d/c", 0, done))).toEqual([null]);
  });

  it("hands an error to the callback", async () => {
    const fs = makeFs();
    const [exists] = await call((done) => fs.copyFile("/d/a", "/d/a", fs.constants.COPYFILE_EXCL, done));
    expect(exists).toMatchObject({ code: "EEXIST", syscall: "copyfile" });
    const [missing] = await call((done) => fs.copyFile("/d/none", "/d/b", done));
    expect(missing).toMatchObject({ code: "ENOENT" });
    expect(() => fs.copyFile("/d/a", "/d/b")).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
  });
});

describe("fs.rm", () => {
  it("removes files, and directories when told to", async () => {
    const fs = makeFs();
    expect(await call((done) => fs.rm("/d/a", done))).toEqual([null]);
    expect(fs.existsSync("/d/a")).toBe(false);
    const [refused] = await call((done) => fs.rm("/d", done));
    expect(refused).toBeInstanceOf(Error);
    expect(fs.existsSync("/d")).toBe(true);
    expect(await call((done) => fs.rm("/d", { recursive: true }, done))).toEqual([null]);
    expect(fs.existsSync("/d")).toBe(false);
  });

  it("only minds a missing file without force", async () => {
    const fs = makeFs();
    const [missing] = await call((done) => fs.rm("/none", done));
    expect(missing).toMatchObject({ code: "ENOENT" });
    expect(await call((done) => fs.rm("/none", { force: true }, done))).toEqual([null]);
  });
});

describe("fs.Stats, fs.Dirent and fs.Dir", () => {
  it("are the classes of what fs gives", async () => {
    const fs = makeFs();
    const stats = fs.statSync("/d/a");
    expect(stats).toBeInstanceOf(fs.Stats);
    expect(fs.lstatSync("/d")).toBeInstanceOf(fs.Stats);
    expect(await fs.promises.stat("/d/a")).toBeInstanceOf(fs.Stats);
    expect(fs.opendirSync("/d")).toBeInstanceOf(fs.Dir);
    for (const entry of fs.readdirSync("/d", { withFileTypes: true })) expect(entry).toBeInstanceOf(fs.Dirent);
    expect([fs.Stats.name, fs.Dirent.name, fs.Dir.name]).toEqual(["Stats", "Dirent", "Dir"]);
  });

  it("give dates that stay the same and can be set", () => {
    const stats = makeFs().statSync("/d/a");
    expect(stats.mtime).toBeInstanceOf(Date);
    expect(stats.mtime).toBe(stats.mtime);
    expect(stats.mtime.getTime()).toBe(Math.round(stats.mtimeMs));
    const other = new Date(0);
    stats.mtime = other;
    expect(stats.mtime).toBe(other);
  });

  it("Dirent knows its kind", () => {
    const fs = makeFs();
    const link = new fs.Dirent("name", fs.constants.UV_DIRENT_LINK, "/p");
    expect([link.isSymbolicLink(), link.isFile(), link.isDirectory()]).toEqual([true, false, false]);
    expect([link.name, link.parentPath]).toEqual(["name", "/p"]);
  });
});

describe("the constants", () => {
  it("are the same in fs, os and constants", () => {
    const fs = makeFs();
    expect([fs.F_OK, fs.R_OK, fs.W_OK, fs.X_OK]).toEqual([0, 4, 2, 1]);
    expect(fs.FileReadStream).toBe(fs.ReadStream);
    expect(fs.FileWriteStream).toBe(fs.WriteStream);
    const flat = constants as unknown as Record<string, number>;
    for (const name of ["O_RDONLY", "O_CREAT", "S_IFMT", "COPYFILE_EXCL"]) expect(flat[name]).toBe(fs.constants[name]);
    expect(flat.ENOENT).toBe(2);
    expect(flat.ENOENT).toBe(os.constants.errno.ENOENT);
    expect(flat.SIGTERM).toBe(os.constants.signals.SIGTERM);
    expect(os.constants.dlopen.RTLD_NOW).toBe(2);
    expect(Object.isFrozen(flat)).toBe(true);
  });
});
