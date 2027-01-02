import { describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { buildFileSystemBridge } from "../polyfills/fs";

const BEFORE = "link>real real/f=f real/sub/";

/** A program in /w, where `link` leads to the directory `real`. */
function setUp() {
  const volume = new MemoryVolume();
  const fs = buildFileSystemBridge(volume, () => "/w") as any;
  fs.mkdirSync("/w/real/sub", { recursive: true });
  fs.writeFileSync("real/f", "f");
  fs.symlinkSync("real", "link");
  return { volume, fs };
}

/** What is in /w: `path=content`, `path>target`, and `path/` for an empty directory. */
function listing(fs: any, directory = "/w", prefix = ""): string {
  const found: string[] = [];
  for (const name of fs.readdirSync(directory).sort()) {
    const path = `${directory}/${name}`;
    const stats = fs.lstatSync(path);
    if (stats.isSymbolicLink()) found.push(`${prefix}${name}>${fs.readlinkSync(path)}`);
    else if (stats.isDirectory()) found.push(listing(fs, path, `${prefix}${name}/`) || `${prefix}${name}/`);
    else found.push(`${prefix}${name}=${fs.readFileSync(path, "utf8")}`);
  }
  return found.join(" ");
}

/** The error as `code syscall path dest`. */
function errorOf(run: () => unknown): string {
  try {
    run();
  } catch (error: any) {
    return [error.code, error.syscall, error.path, error.dest].filter((part) => part !== undefined).join(" ").replaceAll("/w/", "");
  }
  return "none";
}

type Case = [name: string, after: string, run: (fs: any) => void];

describe("fs, through a link to a directory", () => {
  it.each<Case>([
    ["writes a new file", "link>real real/f=f real/n=n real/sub/", (fs) => fs.writeFileSync("link/n", "n")],
    ["writes over one", "link>real real/f=2 real/sub/", (fs) => fs.writeFileSync("link/f", "2")],
    ["appends", "link>real real/f=f2 real/sub/", (fs) => fs.appendFileSync("link/f", "2")],
    ["opens a new file", "link>real real/f=f real/n=ab real/sub/", (fs) => {
      const fd = fs.openSync("link/n", "w");
      fs.writeSync(fd, "a");
      fs.writeSync(fd, "b");
      fs.closeSync(fd);
    }],
    ["truncates", "link>real real/f= real/sub/", (fs) => fs.truncateSync("link/f")],
    ["makes a directory", "link>real real/d/ real/f=f real/sub/", (fs) => fs.mkdirSync("link/d")],
    ["makes several", "link>real real/d/e/ real/f=f real/sub/", (fs) => {
      expect(fs.mkdirSync("link/d/e", { recursive: true })).toBe("/w/link/d");
    }],
    ["makes none that are there", BEFORE, (fs) => {
      expect(fs.mkdirSync("link/sub", { recursive: true })).toBeUndefined();
      expect(fs.mkdirSync("link", { recursive: true })).toBeUndefined();
    }],
    ["removes a file", "link>real real/sub/", (fs) => fs.unlinkSync("link/f")],
    ["removes a directory", "link>real real/f=f", (fs) => fs.rmdirSync("link/sub")],
    ["removes a tree", "link>real real/f=f", (fs) => fs.rmSync("link/sub", { recursive: true })],
    ["renames", "link>real real/n=f real/sub/", (fs) => fs.renameSync("link/f", "link/n")],
    ["moves out", "link>real n=f real/sub/", (fs) => fs.renameSync("link/f", "n")],
    ["moves a tree in", "link>real real/f=f real/n/a=a real/sub/", (fs) => {
      fs.mkdirSync("n");
      fs.writeFileSync("n/a", "a");
      fs.renameSync("n", "link/n");
    }],
    ["knows a file by its other name", BEFORE, (fs) => {
      fs.renameSync("link/f", "real/f");
      fs.copyFileSync("link/f", "real/f");
    }],
    ["copies", "link>real real/f=f real/n=f real/sub/", (fs) => fs.copyFileSync("link/f", "link/n")],
    ["makes links", "link>real real/f=2 real/h=2 real/s>f real/sub/", (fs) => {
      fs.symlinkSync("f", "link/s");
      fs.linkSync("link/f", "link/h");
      fs.writeFileSync("link/h", "2");
      expect(fs.readFileSync("link/s", "utf8")).toBe("2");
    }],
    ["goes through more than one", "link>real real/f=f real/n=n real/sub/ two>link", (fs) => {
      fs.symlinkSync("link", "two");
      fs.writeFileSync("two/n", "n");
    }],
    ["leaves with .. the directory it leads to", "d/e/ d/n=n l>d/e link>real real/f=f real/sub/", (fs) => {
      fs.mkdirSync("d/e", { recursive: true });
      fs.symlinkSync("d/e", "l");
      fs.writeFileSync("l/../n", "n");
    }],
  ])("%s", (_name, after, run) => {
    const { fs } = setUp();
    run(fs);
    expect(listing(fs)).toBe(after);
  });

  it("changes what the file itself has", () => {
    const { fs } = setUp();
    fs.statSync("real/f");
    fs.chmodSync("link/f", 0o600);
    fs.utimesSync("link/f", 5, 6);
    expect(fs.statSync("real/f")).toMatchObject({ mtimeMs: 6000, mode: 0o100600 });
  });

  it("tells where a change was made", () => {
    const { volume, fs } = setUp();
    const changed: string[] = [];
    volume.watch("/", { recursive: true }, (_event, name) => changed.push(name!));
    fs.writeFileSync("link/n", "n");
    fs.renameSync("link/n", "link/m");
    fs.unlinkSync("link/m");
    expect(new Set(changed.map((name) => name.replace(/^\//, "")))).toEqual(new Set(["w/real/n", "w/real/m"]));
  });
});

describe("fs, with a link itself", () => {
  it.each<Case>([
    ["removes it", "real/f=f real/sub/", (fs) => fs.unlinkSync("link")],
    ["removes it, and nothing in the directory", "real/f=f real/sub/", (fs) => fs.rmSync("link", { recursive: true })],
    ["removes the directory that it is in", "real/f=f real/sub/", (fs) => {
      fs.mkdirSync("p");
      fs.unlinkSync("link");
      fs.symlinkSync("../real", "p/l");
      fs.rmSync("p", { recursive: true });
    }],
    ["renames it", "l>real real/f=f real/sub/", (fs) => fs.renameSync("link", "l")],
    ["replaces it", "link=a real/f=f real/sub/", (fs) => {
      fs.writeFileSync("a", "a");
      fs.renameSync("a", "link");
    }],
    ["writes the file it leads to", "l>real/f link>real real/f=2 real/sub/", (fs) => {
      fs.symlinkSync("real/f", "l");
      fs.writeFileSync("l", "2");
    }],
    ["makes the file it leads to", "l>real/n link>real real/f=f real/n=2 real/sub/", (fs) => {
      fs.symlinkSync("real/n", "l");
      fs.writeFileSync("l", "2");
    }],
    ["copies to the file it leads to", "a=a l>real/f link>real real/f=a real/sub/", (fs) => {
      fs.writeFileSync("a", "a");
      fs.symlinkSync("real/f", "l");
      fs.copyFileSync("a", "l");
    }],
    ["makes another with a hard link", "l>real/f link>real m>real/f real/f=f real/sub/", (fs) => {
      fs.symlinkSync("real/f", "l");
      fs.linkSync("l", "m");
    }],
    ["copies it, so that it leads to the same", "c>/w/real link>real real/f=f real/sub/ v>real", (fs) => {
      fs.cpSync("link", "c");
      fs.cpSync("link", "v", { verbatimSymlinks: true });
    }],
  ])("%s", (_name, after, run) => {
    const { fs } = setUp();
    run(fs);
    expect(listing(fs)).toBe(after);
  });
});

describe("fs refuses", () => {
  it.each<Case>([
    // what has no directory to be in
    ["writing", "ENOENT open no/a", (fs) => fs.writeFileSync("no/a", "")],
    ["appending", "ENOENT open no/a", (fs) => fs.appendFileSync("no/a", "")],
    ["opening", "ENOENT open no/a", (fs) => fs.openSync("no/a", "w")],
    ["writing by a link", "ENOENT open l", (fs) => {
      fs.symlinkSync("no/a", "l");
      fs.writeFileSync("l", "");
    }],
    ["mkdir", "ENOENT mkdir no/a", (fs) => fs.mkdirSync("no/a")],
    ["mkdtemp", "ENOENT mkdtemp no/a-XXXXXX", (fs) => fs.mkdtempSync("no/a-")],
    ["renaming", "ENOENT rename real/f no/a", (fs) => fs.renameSync("real/f", "no/a")],
    ["copying", "ENOENT copyfile real/f no/a", (fs) => fs.copyFileSync("real/f", "no/a")],
    ["a link", "ENOENT symlink x no/a", (fs) => fs.symlinkSync("x", "no/a")],
    ["a hard link", "ENOENT link real/f no/a", (fs) => fs.linkSync("real/f", "no/a")],
    // a file as if it was one
    ["reading in a file", "ENOTDIR open real/f/a", (fs) => fs.readFileSync("real/f/a")],
    ["writing in a file", "ENOTDIR open real/f/a", (fs) => fs.writeFileSync("real/f/a", "")],
    ["stat in a file", "ENOTDIR stat real/f/a", (fs) => fs.statSync("real/f/a")],
    ["mkdir in a file", "ENOTDIR mkdir real/f/a", (fs) => fs.mkdirSync("real/f/a")],
    ["mkdir -p in a file", "ENOTDIR mkdir real/f/a/b", (fs) => fs.mkdirSync("real/f/a/b", { recursive: true })],
    ["mkdir -p of a file", "EEXIST mkdir real/f", (fs) => fs.mkdirSync("real/f", { recursive: true })],
    // one thing for the other
    ["a file over a directory", "EISDIR rename real/f real/sub", (fs) => fs.renameSync("real/f", "real/sub")],
    ["a directory over a file", "ENOTDIR rename real/sub real/f", (fs) => fs.renameSync("real/sub", "real/f")],
    ["a directory over a link", "ENOTDIR rename real/sub link", (fs) => fs.renameSync("real/sub", "link")],
    ["a directory into itself", "EINVAL rename real link/x", (fs) => fs.renameSync("real", "link/x")],
    ["copying a directory", "EISDIR copyfile real a", (fs) => fs.copyFileSync("real", "a")],
    ["copying over what is there", "EEXIST copyfile real/f link", (fs) => fs.copyFileSync("real/f", "link", 1)],
    ["a hard link to a directory", "EPERM link real a", (fs) => fs.linkSync("real", "a")],
    ["rmdir of a link", "ENOTDIR rmdir link", (fs) => fs.rmdirSync("link")],
    ["a link where one is", "EEXIST symlink x link", (fs) => fs.symlinkSync("x", "link")],
    ["reading a directory", "EISDIR read", (fs) => fs.readFileSync("real")],
    // what isn't there
    ["opendir", "ENOENT opendir no", (fs) => fs.opendirSync("no")],
    ["realpath", "ENOENT lstat no", (fs) => fs.realpathSync("no")],
    ["native realpath", "ENOENT realpath no", (fs) => fs.realpathSync.native("no")],
    ["an empty path", "ENOENT open ", (fs) => fs.readFileSync("")],
    ["links in a circle", "ELOOP open l", (fs) => {
      fs.symlinkSync("m", "l");
      fs.symlinkSync("l", "m");
      fs.writeFileSync("l", "");
    }],
  ])("%s", (_name, error, run) => {
    const { fs } = setUp();
    expect(errorOf(() => run(fs))).toBe(error);
    expect(fs.existsSync("no")).toBe(false);
    expect(fs.readFileSync("real/f", "utf8")).toBe("f");
  });

  it("a path of another type first", () => {
    const { fs } = setUp();
    expect(errorOf(() => fs.linkSync("", 1))).toBe("ERR_INVALID_ARG_TYPE");
    expect(errorOf(() => fs.linkSync("real/f", ""))).toBe("ENOENT link ");
  });

  it("an empty path for what may be missing", () => {
    const { fs } = setUp();
    expect(fs.existsSync("")).toBe(false);
    expect(fs.statSync("", { throwIfNoEntry: false })).toBeUndefined();
  });
});

describe("a volume", () => {
  it("makes the directories it needs, for those who use it directly", () => {
    const { volume } = setUp();
    volume.writeFileSync("/a/b", "1");
    volume.renameSync("/a/b", "/c/d");
    volume.copyFileSync("/c/d", "/e/f");
    volume.symlinkSync("/c", "/g/h");
    volume.linkSync("/c/d", "/i/j");
    expect(volume.readFileSync("/g/h/d", "utf8")).toBe("1");
    expect(volume.readFileSync("/i/j", "utf8")).toBe("1");
  });

  it("gives a copy the mode of the file", () => {
    const { volume } = setUp();
    volume.chmodSync("/w/real/f", 0o755);
    volume.copyFileSync("/w/real/f", "/w/a");
    expect(volume.statSync("/w/a").mode & 0o777).toBe(0o755);
  });

  it("notes when the entries of a directory changed", () => {
    const { volume } = setUp();
    for (const change of [
      () => volume.writeFileSync("/w/real/n", ""),
      () => volume.renameSync("/w/real/n", "/w/real/m"),
      () => volume.unlinkSync("/w/real/m"),
      () => volume.mkdirSync("/w/real/d"),
    ]) {
      volume.utimesSync("/w/real", 5, 5);
      change();
      expect(volume.statSync("/w/real").mtimeMs).toBeGreaterThan(5000);
    }
    // (but not what is in the files)
    volume.utimesSync("/w/real", 5, 5);
    volume.writeFileSync("/w/real/f", "2");
    expect(volume.statSync("/w/real").mtimeMs).toBe(5000);
  });
});
