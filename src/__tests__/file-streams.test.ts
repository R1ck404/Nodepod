import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { buildFileSystemBridge } from "../polyfills/fs";
import { Server } from "../polyfills/http";
import { TcpSocket } from "../polyfills/net";
import { Readable, promises } from "../polyfills/stream";

const { pipeline, finished } = promises;

function makeFs() {
  const fs = buildFileSystemBridge(new MemoryVolume()) as any;
  fs.mkdirSync("/d");
  fs.writeFileSync("/d/a", "0123456789");
  return fs;
}

const closed = (stream: any) => new Promise((resolve) => stream.on("close", resolve));

function record(stream: any, ...names: string[]): string[] {
  const events: string[] = [];
  for (const name of names) stream.on(name, (value: any) => events.push(value instanceof Error ? `${name} ${(value as any).code}` : name));
  return events;
}

describe("fs.ReadStream", () => {
  it("opens the file, and closes it at the end", async () => {
    const fs = makeFs();
    const stream = fs.createReadStream("/d/a");
    expect([stream.pending, stream.fd]).toEqual([true, null]);
    const events = record(stream, "open", "ready", "end", "close");
    let fd = -1;
    stream.on("open", (given: number) => (fd = given));
    stream.resume();
    await closed(stream);
    expect(events).toEqual(["open", "ready", "end", "close"]);
    expect([stream.fd, stream.bytesRead]).toEqual([null, 10]);
    expect(() => fs.fstatSync(fd)).toThrow(expect.objectContaining({ code: "EBADF" }));
  });

  it("gives text with an encoding, in options or by itself", async () => {
    const fs = makeFs();
    fs.writeFileSync("/d/text", "é€😀");
    expect(await (fs.createReadStream("/d/text", { encoding: "utf8", highWaterMark: 2 }) as any).toArray()).toEqual(["é", "€", "😀"]);
    expect(await (fs.createReadStream("/d/a", "latin1") as any).toArray()).toEqual(["0123456789"]);
  });

  it("reads a part, in pieces", async () => {
    const fs = makeFs();
    const stream = fs.createReadStream("/d/a", { start: 2, end: 8, highWaterMark: 3 });
    expect((await stream.toArray()).map(String)).toEqual(["234", "567", "8"]);
  });

  it("fails on a file that isn't there", async () => {
    const fs = makeFs();
    const stream = fs.createReadStream("/d/none");
    const events = record(stream, "open", "error", "close");
    await closed(stream);
    expect(events).toEqual(["error ENOENT", "close"]);
    await expect(fs.createReadStream("/d/none").toArray()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("closes the file when it is stopped halfway", async () => {
    const fs = makeFs();
    const stream = fs.createReadStream("/d/a", { highWaterMark: 1 });
    const done = closed(stream);
    for await (const _ of stream) break;
    await done;
    expect(stream.fd).toBeNull();
  });

  it("works with an open() that was replaced, as graceful-fs does", async () => {
    const fs = makeFs();
    class Slow extends fs.ReadStream {
      constructor(path: string) {
        super(path);
      }

      open() {
        setTimeout(() => {
          const self = this as any;
          if (self.path === "/d/none") {
            self.destroy();
            self.emit("error", new Error("not there"));
            return;
          }
          self.fd = fs.openSync(self.path, "r");
          self.emit("open", self.fd);
          self.read();
        }, 2);
      }
    }
    expect((await (new Slow("/d/a") as any).toArray()).map(String)).toEqual(["0123456789"]);
    const failing = new Slow("/d/none") as any;
    const events = record(failing, "error", "close");
    await closed(failing);
    expect(events).toEqual(["error undefined", "close"]);
  });
});

describe("fs.WriteStream", () => {
  it("writes what was held back before it ends", async () => {
    const fs = makeFs();
    const stream = fs.createWriteStream("/d/b");
    stream.cork();
    stream.write("1");
    stream.cork();
    stream.write("2");
    stream.end("3");
    await finished(stream);
    expect(fs.readFileSync("/d/b", "utf8")).toBe("123");
    expect(stream.bytesWritten).toBe(3);
  });

  it("writes text in the encoding of the stream", async () => {
    const fs = makeFs();
    const stream = fs.createWriteStream("/d/b", "latin1");
    stream.write("é");
    stream.end("é", "utf8");
    await closed(stream);
    expect(fs.readFileSync("/d/b").toString("hex")).toBe("e9c3a9");
  });

  it("tells a write that it is too late", async () => {
    const fs = makeFs();
    const stream = fs.createWriteStream("/d/b");
    const told = new Promise<any>((resolve) => stream.write("x", resolve));
    stream.destroy();
    expect(await told).toMatchObject({ code: "ERR_STREAM_DESTROYED" });
  });

  it("copies a file", async () => {
    const fs = makeFs();
    fs.writeFileSync("/d/big", Buffer.alloc(300_000, "abc"));
    await pipeline(fs.createReadStream("/d/big"), fs.createWriteStream("/d/copy"));
    expect(fs.readFileSync("/d/copy").equals(fs.readFileSync("/d/big"))).toBe(true);
  });
});

describe("the streams of a FileHandle", () => {
  it("write to its file and close it", async () => {
    const fs = makeFs();
    const handle = await fs.promises.open("/d/b", "w");
    const stream = handle.createWriteStream();
    stream.end("text");
    await closed(stream);
    expect(fs.readFileSync("/d/b", "utf8")).toBe("text");
    expect(handle.fd).toBe(-1);
    await handle.close();

    const read = await fs.promises.open("/d/b");
    expect(await read.createReadStream({ encoding: "utf8", start: 1 }).toArray()).toEqual(["ext"]);
  });
});

describe("streams of the network", () => {
  it("send a file as the response of a server", async () => {
    const fs = makeFs();
    const events: string[] = [];
    const server = new Server((_req: any, res: any) => {

      res.on("finish", () => events.push("finish"));
      res.on("close", () => events.push("close"));
      void pipeline(fs.createReadStream("/d/a", { highWaterMark: 4 }), res).then(() => events.push("done"));
    });
    const response = await server.dispatchRequest("GET", "/", {});
    expect(String(response.body)).toBe("0123456789");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events.sort()).toEqual(["close", "done", "finish"]);
  });

  it("close a socket when the other side ends, unless that was not asked", async () => {
    const socket = new TcpSocket();
    const events = record(socket, "end", "finish", "close");
    socket.resume();
    socket._feedData("x");
    socket._feedEnd();
    await closed(socket);
    expect(events).toEqual(["end", "finish", "close"]);
    expect(socket.readyState).toBe("closed");

    const half = new TcpSocket({ allowHalfOpen: true });
    half.resume();
    half._feedEnd();
    await new Promise((resolve) => half.on("end", resolve));
    await Promise.resolve();
    expect([half.destroyed, half.writable]).toEqual([false, true]);
  });

  it("tell a socket's listeners whether an error closed it", async () => {
    const socket = new TcpSocket();
    socket.on("error", () => {});
    socket.destroy(new Error("lost"));
    expect(await closed(socket)).toBe(true);
    const other = new TcpSocket();
    other.destroy();
    expect(await closed(other)).toBe(false);
    expect(other).toBeInstanceOf(Readable);
  });
});
