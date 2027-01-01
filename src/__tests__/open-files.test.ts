import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { buildFileSystemBridge } from "../polyfills/fs";
import { promisify } from "../polyfills/util";
import { Buffer } from "../polyfills/buffer";
import { createInputStream } from "../helpers/terminal-streams";

function setUp(files: Record<string, string> = {}) {
  const volume = new MemoryVolume();
  for (const [path, text] of Object.entries(files)) volume.writeFileSync(path, text);
  return { volume, fs: buildFileSystemBridge(volume) as any };
}

const text = (view: ArrayBufferView) => Buffer.from(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength).toString();

describe("FileHandle", () => {
  it("fills the buffer that it is given", async () => {
    const { fs } = setUp({ "/f": "hello world" });
    const handle = await fs.promises.open("/f");
    const buffer = Buffer.alloc(5);
    const result = await handle.read(buffer, 0, 5, 6);
    expect(result.bytesRead).toBe(5);
    expect(result.buffer).toBe(buffer);
    expect(text(buffer)).toBe("world");
    // (without a position it goes on from where it was)
    await handle.read(buffer);
    await handle.read(buffer);
    expect(text(buffer)).toBe(" worl");
    await handle.close();
    expect(handle.fd).toBe(-1);
    await expect(handle.stat()).rejects.toMatchObject({ code: "EBADF" });
  });

  it("takes options, other views, and no arguments at all", async () => {
    const { fs } = setUp({ "/f": "hello world" });
    const handle = await fs.promises.open("/f");
    const view = new DataView(new ArrayBuffer(4));
    await handle.read(view, { offset: 1, position: 2n });
    expect(text(view)).toBe("\0llo");
    const { bytesRead, buffer } = await handle.read();
    expect(text(buffer.subarray(0, bytesRead))).toBe("hello world");
    await expect(handle.read(buffer, 0, 99_999)).rejects.toMatchObject({ code: "ERR_OUT_OF_RANGE" });
    await handle.close();
  });

  it("writes where it is, and a whole iterable", async () => {
    const { volume, fs } = setUp();
    const handle = await fs.promises.open("/f", "w+");
    await handle.write("one ");
    await handle.write(Buffer.from("-two-"), 1, 3);
    await handle.writev([Buffer.from("!"), Buffer.from("?")]);
    await handle.writeFile((async function* () {
      yield " a";
      yield " b";
    })());
    await handle.write("ONE", 0);
    expect(volume.readFileSync("/f", "utf8")).toBe("ONE two!? a b");
    await handle.truncate(3);
    expect((await handle.stat()).size).toBe(3);
    await handle.close();
    expect(volume.readFileSync("/f", "utf8")).toBe("ONE");
  });

  it("gives lines, streams and web streams", async () => {
    const { fs } = setUp({ "/f": "a\nb\r\nc" });
    const lines = [];
    for await (const line of (await fs.promises.open("/f")).readLines()) lines.push(line);
    expect(lines).toEqual(["a", "b", "c"]);

    const handle = await fs.promises.open("/f");
    let all = "";
    for await (const chunk of handle.readableWebStream()) all += text(chunk);
    expect(all).toBe("a\nb\r\nc");
    await handle.close();

    const streamed = await fs.promises.open("/f");
    all = "";
    for await (const chunk of streamed.createReadStream({ start: 2, end: 2, encoding: "utf8" })) all += chunk;
    expect(all).toBe("b");
    expect(streamed.fd).toBe(-1);
  });

  it("can be closed without the handle, and waits for its streams", async () => {
    const { fs } = setUp({ "/f": "x" });
    const handle = await fs.promises.open("/f", "r+");
    const closed = vi.fn();
    handle.on("close", closed);
    const { close } = handle;
    await Promise.all([close(), close()]);
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe("file descriptors", () => {
  it("keep a position, unless one is given", () => {
    const { volume, fs } = setUp({ "/f": "hello world" });
    const fd = fs.openSync("/f", "r+");
    const buffer = Buffer.alloc(5);
    expect(fs.readSync(fd, buffer)).toBe(5);
    expect(fs.readSync(fd, buffer, { position: 6 })).toBe(5);
    expect(text(buffer)).toBe("world");
    expect(fs.writeSync(fd, "-", 0)).toBe(1);
    expect(fs.writeSync(fd, "2d2d", null, "hex")).toBe(2);
    expect(volume.readFileSync("/f", "utf8")).toBe("-ello--orld");
    expect(fs.readFileSync(fd, "utf8")).toBe("orld");
    expect(fs.readFileSync(fd, "utf8")).toBe("");
    fs.closeSync(fd);
    expect(() => fs.closeSync(fd)).toThrow(/EBADF/);
  });

  it("only do what they were opened for", () => {
    const { volume, fs } = setUp({ "/f": "abc" });
    const reading = fs.openSync("/f", "r");
    expect(() => fs.writeSync(reading, "x")).toThrow(/EBADF: bad file descriptor, write/);
    const appending = fs.openSync("/f", "a");
    expect(() => fs.readSync(appending, Buffer.alloc(1))).toThrow(/EBADF: bad file descriptor, read/);
    fs.writeSync(appending, "!", 0);
    expect(volume.readFileSync("/f", "utf8")).toBe("abc!");
    expect(() => fs.openSync("/f", "wx")).toThrow(/EEXIST/);
    expect(() => fs.openSync("/f", "zz")).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" }));
    expect(() => fs.readSync(reading, Buffer.alloc(2), 1, 2)).toThrow(expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }));
  });

  it("take every form of callback", async () => {
    const { fs } = setUp({ "/f": "hello" });
    const fd = fs.openSync("/f", "r+");
    const call = (method: string, ...args: unknown[]) =>
      new Promise<unknown[]>((resolve) => fs[method](fd, ...args, (...results: unknown[]) => resolve(results)));
    const [error, count, buffer] = await call("read");
    expect([error, count, (buffer as Uint8Array).length]).toEqual([null, 5, 16384]);
    const four = Buffer.alloc(4, ".");
    expect(await call("read", four, { offset: 1, position: 1 })).toEqual([null, 3, four]);
    expect(text(four)).toBe(".ell");
    expect(await call("write", "J", 0)).toEqual([null, 1, "J"]);
    expect(await call("write", Buffer.from("abc"), { offset: 2, position: 4 })).toEqual([null, 1, Buffer.from("abc")]);
    expect(fs.readFileSync("/f", "utf8")).toBe("Jellc");
    expect(() => fs.read(fd, four, 0, 9, 0, () => {})).toThrow(expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }));
  });

  it("give an object to util.promisify()", async () => {
    const { fs } = setUp({ "/f": "hello" });
    const fd = fs.openSync("/f", "r+");
    const buffer = Buffer.alloc(2);
    expect(await promisify(fs.read)(fd, buffer, 0, 2, 0)).toEqual({ bytesRead: 2, buffer });
    expect(await promisify(fs.write)(fd, "xyz")).toEqual({ bytesWritten: 3, buffer: "xyz" });
    expect(await promisify(fs.exists)("/f")).toBe(true);
    expect(promisify(fs.stat).name).toBe("stat");
  });

  it("have devices", () => {
    const { volume, fs } = setUp();
    fs.writeFileSync("/dev/null", "gone");
    expect(fs.readFileSync("/dev/null", "utf8")).toBe("");
    expect(volume.existsSync("/dev/null") && volume.readFileSync("/dev/null", "utf8")).toBeFalsy();
    const fd = fs.openSync("/dev/urandom", "r");
    const buffer = Buffer.alloc(70_000);
    expect(fs.readSync(fd, buffer)).toBe(70_000);
    expect(buffer.subarray(65_536).some((byte: number) => byte !== 0)).toBe(true);
  });
});

describe("the standard streams as files", () => {
  const original = globalThis.process;
  afterEach(() => {
    globalThis.process = original;
  });

  function withStreams() {
    const stdin = createInputStream() as any;
    const written: string[] = [];
    const output = (name: string) => ({
      _write: (chunk: Uint8Array, _encoding: string, done: () => void) => {
        written.push(`${name}:${text(chunk)}`);
        done();
      },
    });
    globalThis.process = { ...original, stdin, stdout: output("out"), stderr: output("err") } as any;
    return { stdin, written };
  }

  it("write to stdout and stderr", () => {
    const { fs } = setUp();
    const { written } = withStreams();
    fs.writeSync(1, "a");
    fs.writeFileSync(2, "b");
    fs.appendFileSync("/dev/stdout", "c");
    expect(written).toEqual(["out:a", "err:b", "out:c"]);
  });

  it("read the input at once when it's complete", () => {
    const { fs } = setUp();
    const { stdin } = withStreams();
    stdin._feedData("some ");
    expect(() => fs.readFileSync(0)).toThrow(/EAGAIN/);
    stdin._feedData("input");
    stdin._feedEnd();
    expect(fs.readFileSync(0, "utf8")).toBe("some input");
    expect(fs.readFileSync("/dev/stdin", "utf8")).toBe("");
  });

  it("read it in pieces", () => {
    const { fs } = setUp();
    const { stdin } = withStreams();
    const buffer = Buffer.alloc(3);
    stdin._feedData("hello");
    expect([fs.readSync(0, buffer), text(buffer)]).toEqual([3, "hel"]);
    expect([fs.readSync(0, buffer), text(buffer.subarray(0, 2))]).toEqual([2, "lo"]);
    expect(() => fs.readSync(0, buffer)).toThrow(/EAGAIN/);
    stdin._feedEnd();
    expect(fs.readSync(0, buffer)).toBe(0);
  });

  it("wait for it when they can", async () => {
    const { fs } = setUp();
    const { stdin } = withStreams();
    const whole = fs.promises.readFile("/dev/stdin", "utf8");
    setTimeout(() => stdin._feedData("late "), 5);
    setTimeout(() => stdin._feedData("input"), 10);
    setTimeout(() => stdin._feedEnd(), 15);
    expect(await whole).toBe("late input");

    const second = withStreams().stdin;
    const buffer = Buffer.alloc(8);
    const read = promisify<{ bytesRead: number }>(fs.read)(0, buffer, 0, 8, null);
    setTimeout(() => second._feedData("abc"), 5);
    expect((await read).bytesRead).toBe(3);
    expect(text(buffer.subarray(0, 3))).toBe("abc");
  });
});

describe("writes to an open file", () => {
  function listen(volume: MemoryVolume) {
    const events: string[] = [];
    volume.watch("/", { recursive: true }, (event, name) => void events.push(`${event} ${name}`));
    return events;
  }

  it("can be read at once, and are announced when it is closed", () => {
    const { volume, fs } = setUp();
    const events = listen(volume);
    const fd = fs.openSync("/log", "w");
    fs.writeSync(fd, "one ");
    fs.writeSync(fd, "two");
    expect(fs.readFileSync("/log", "utf8")).toBe("one two");
    expect(fs.statSync("/log").size).toBe(7);
    expect(events).toEqual([]);
    fs.closeSync(fd);
    expect(events).toEqual(["rename log"]);
  });

  it("are announced after a while when it stays open, or when someone needs them", async () => {
    const { volume, fs } = setUp();
    const events = listen(volume);
    const fd = fs.openSync("/log", "w");
    fs.writeSync(fd, "one");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events).toEqual(["rename log"]);
    fs.writeSync(fd, "two");
    volume.settleWrites();
    expect(events).toEqual(["rename log", "change log"]);
    volume.settleWrites();
    expect(events).toHaveLength(2);
  });

  it("are kept apart from what others have read", () => {
    const { volume, fs } = setUp({ "/f": "aaaa" });
    const fd = fs.openSync("/f", "r+");
    const before = volume.readFileSync("/f");
    fs.writeSync(fd, "bb");
    const between = volume.readFileSync("/f");
    fs.writeSync(fd, "cc");
    expect([text(before), text(between), volume.readFileSync("/f", "utf8")]).toEqual(["aaaa", "bbaa", "bbcc"]);
  });

  it("go to a file that was renamed or removed in the meantime", () => {
    const { volume, fs } = setUp();
    const events = listen(volume);
    const fd = fs.openSync("/a", "w");
    fs.writeSync(fd, "1");
    fs.renameSync("/a", "/b");
    fs.writeSync(fd, "2");
    expect(fs.readFileSync("/b", "utf8")).toBe("12");
    fs.unlinkSync("/b");
    fs.writeSync(fd, "3");
    expect(fs.fstatSync(fd).size).toBe(3);
    events.length = 0;
    fs.closeSync(fd);
    expect(events).toEqual([]);
    expect(volume.existsSync("/b")).toBe(false);
  });
});
