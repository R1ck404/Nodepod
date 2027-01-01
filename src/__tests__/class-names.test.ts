import { describe, it, expect, afterEach } from "vitest";
import * as nodeModule from "node:module";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import { nameClasses, withName } from "../helpers/class-names";

const nodeProcess = globalThis.process;
afterEach(() => {
  globalThis.process = nodeProcess;
});

function run(code: string): any {
  const vol = new MemoryVolume();
  vol.writeFileSync("/a.cjs", code);
  return new ScriptEngine(vol, { cwd: "/" }).runFile("/a.cjs").exports;
}

describe("the names of core classes", () => {
  it("are those of Node's", () => {
    const classes: Record<string, string[]> = {
      assert: ["AssertionError"],
      async_hooks: ["AsyncLocalStorage", "AsyncResource"],
      buffer: ["Buffer", "Blob", "File"],
      crypto: ["KeyObject"],
      events: ["EventEmitter", "EventEmitterAsyncResource"],
      fs: ["ReadStream", "WriteStream"],
      http: ["Agent", "ClientRequest", "IncomingMessage", "Server", "ServerResponse"],
      https: ["Agent", "Server"],
      module: ["Module", "SourceMap"],
      net: ["BlockList", "Server", "Socket", "Stream"],
      readline: ["Interface"],
      stream: ["Readable", "Writable", "Duplex", "Transform", "PassThrough", "Stream"],
      string_decoder: ["StringDecoder"],
      tls: ["TLSSocket", "Server"],
      tty: ["ReadStream", "WriteStream"],
      url: ["URL", "URLSearchParams"],
      util: ["TextDecoder", "TextEncoder"],
      vm: ["Script"],
      worker_threads: ["MessageChannel", "MessagePort", "Worker"],
      zlib: ["BrotliCompress", "Deflate", "Gunzip", "Gzip", "Inflate"],
    };
    const nodeRequire = nodeModule.createRequire(import.meta.url);
    const expected = Object.entries(classes).flatMap(([id, keys]) => keys.map((key) => `${id}.${key}: ${nodeRequire(id)[key].name}`));
    expect(
      run(`const out = [];
        for (const [id, keys] of Object.entries(${JSON.stringify(classes)}))
          for (const key of keys) out.push(id + "." + key + ": " + require(id)[key].name);
        module.exports = out;`),
    ).toEqual(expected);
  });

  it("are those of Node's for objects it hands out", () => {
    expect(
      run(`const timer = setTimeout(() => {}, 1);
        clearTimeout(timer);
        require("fs").mkdirSync("/d/e", { recursive: true });
        module.exports = [
          timer, Promise.resolve(), (async () => {})().then(() => {}), Buffer.from("a"), new TextDecoder(),
          require("fs").readdirSync("/d", { withFileTypes: true })[0], require("fs").createReadStream("/a.cjs"),
          require("net").createServer(), require("http").createServer(),
        ].map((value) => value.constructor.name);`),
    ).toEqual(["Timeout", "Promise", "Promise", "Buffer", "TextDecoder", "Dirent", "ReadStream", "Server", "Server"]);
  });

  it("net has Socket, Stream and Server", () => {
    expect(
      run(`const net = require("net");
        const socket = new net.Socket();
        class Mine extends net.Socket {}
        module.exports = [
          socket instanceof net.Socket, socket instanceof require("stream").Duplex, net.Stream === net.Socket,
          net.createServer() instanceof net.Server, new Mine() instanceof net.Socket,
        ];`),
    ).toEqual([true, true, true, true, true]);
  });
});

describe("nameClasses", () => {
  it("names what it is exported as, unless it has its name", () => {
    const x = class {};
    const y = class {};
    const own = withName("Own", class {});
    const fn = () => {};
    nameClasses({ First: x, Alias: own, Other: y, fn, lower: fn, CONSTANT: 1, Nothing: undefined });
    expect([x, y, own, fn].map((value) => value.name)).toEqual(["First", "Other", "Own", "fn"]);
  });
});
