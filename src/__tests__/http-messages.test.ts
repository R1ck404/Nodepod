import { afterEach, describe, expect, it } from "vitest";
import * as http from "../polyfills/http";
import * as net from "../polyfills/net";
import { Readable, Writable } from "../polyfills/stream";

// (every one of these passes with Node's own modules too)

const servers: any[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

type Handler = (req: any, res: any) => void;

async function serve(handler?: Handler, options: any = {}): Promise<any> {
  const server: any = http.createServer(options, handler as any);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

const to = (server: any, options: any = {}) => ({ host: "127.0.0.1", port: server.address().port, agent: false as const, ...options });

const settled = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

async function text(stream: any): Promise<string> {
  let all = "";
  for await (const chunk of stream) all += chunk;
  return all;
}

/** Sends a request and reads the whole answer. */
async function ask(server: any, options: any = {}, body?: string): Promise<{ res: any; text: string }> {
  const res: any = await new Promise((resolve, reject) => {
    http.request(to(server, options), resolve as any).on("error", reject).end(body);
  });
  return { res, text: await text(res) };
}

describe("a request and its response", () => {
  it("are streams, with an order of events", async () => {
    const events: string[] = [];
    const note = (name: string, emitter: any, ...names: string[]) => {
      for (const event of names) emitter.on(event, () => events.push(`${name} ${event}`));
    };
    const server = await serve((req, res) => {
      note("server request", req, "end");
      note("server response", res, "finish", "close");
      req.resume().on("end", () => res.end("answer"));
    });
    const req: any = http.request(to(server, { method: "POST" }));
    note("request", req, "socket", "finish", "response", "close");
    req.on("response", (res: any) => {
      note("response", res, "end", "close");
      res.resume();
    });
    req.end("question");
    await new Promise((resolve) => req.on("close", resolve));
    await settled();

    const client = events.filter((event) => !event.startsWith("server"));
    expect(client).toEqual(["request socket", "request finish", "request response", "response end", "response close", "request close"]);
    const served = events.filter((event) => event.startsWith("server"));
    expect(served).toEqual(["server request end", "server response finish", "server response close"]);
  });

  it("have the headers as they were sent", async () => {
    const server = await serve((req, res) => {
      res.writeHead(203, "Fine", { "X-Two": ["1", "2"], "Set-Cookie": ["a=1", "b=2"] });
      res.end(JSON.stringify([req.method, req.url, req.headers["x-one"], req.headers.cookie, req.headersDistinct["x-one"], req.rawHeaders.slice(0, 4)]));
    });
    const { res, text } = await ask(server, { path: "/a?b=1", headers: { "X-One": ["1", "2"], Cookie: ["c=1", "d=2"] } });
    expect(JSON.parse(text)).toEqual(["GET", "/a?b=1", "1, 2", "c=1; d=2", ["1", "2"], ["X-One", "1", "X-One", "2"]]);
    expect([res.statusCode, res.statusMessage]).toEqual([203, "Fine"]);
    expect(res.headers["x-two"]).toBe("1, 2");
    expect(res.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
    expect(res.rawHeaders.slice(0, 4)).toEqual(["X-Two", "1", "X-Two", "2"]);
  });

  it("say how long the body is, or send it in chunks", async () => {
    const server = await serve((req, res) => {
      if (req.url === "/chunks") res.write("a");
      if (req.url === "/trailer") {
        res.setHeader("Trailer", "x-sum");
        res.write("a");
        res.addTrailers({ "x-sum": "7" });
      }
      res.end("b");
    });
    expect((await ask(server)).res.headers["content-length"]).toBe("1");
    const chunks = await ask(server, { path: "/chunks" });
    expect([chunks.text, chunks.res.headers["transfer-encoding"]]).toEqual(["ab", "chunked"]);
    expect((await ask(server, { path: "/trailer" })).res.trailers).toEqual({ "x-sum": "7" });
  });

  it("bring trailers along in a request too", async () => {
    const server = await serve((req, res) => req.resume().on("end", () => res.end(JSON.stringify([req.trailers, req.rawTrailers]))));
    const answer = new Promise<string>((resolve) => {
      const req: any = http.request(to(server, { method: "POST", headers: { Trailer: "X-Sum" } }), (res) => resolve(text(res)));
      req.write("a");
      req.addTrailers({ "X-Sum": "7" });
      req.end();
    });
    expect(JSON.parse(await answer)).toEqual([{ "x-sum": "7" }, ["X-Sum", "7"]]);
  });

  it("don't wait for the end of the body", async () => {
    let finish!: () => void;
    const server = await serve((_req, res) => {
      res.write("first");
      finish = () => res.end("last");
    });
    const res: any = await new Promise((resolve) => http.get(to(server), resolve as any));
    const [first] = await new Promise<any[]>((resolve) => res.once("data", (...args: any[]) => resolve(args)));
    expect(String(first)).toBe("first");
    expect(res.complete).toBe(false);
    finish();
    expect(await text(res)).toBe("last");
    expect(res.complete).toBe(true);
  });

  it("make the server wait for a slow reader", async () => {
    let written = 0;
    const server = await serve((_req, res) => {
      const body = new Readable({
        read() {
          (this as any).push(written++ < 200 ? Buffer.alloc(64 * 1024) : null);
        },
      });
      (body as any).pipe(res);
    });
    const res: any = await new Promise((resolve) => http.get(to(server), resolve as any));
    await settled(60);
    expect(written).toBeLessThan(150);
    let size = 0;
    for await (const chunk of res) size += chunk.length;
    expect(size).toBe(200 * 64 * 1024);
  });

  it("can be piped through", async () => {
    const target = await serve((req, res) => req.pipe(res));
    const proxy = await serve((req, res) => {
      const onwards: any = http.request(to(target, { method: req.method }), (answer: any) => answer.pipe(res));
      req.pipe(onwards);
    });
    expect((await ask(proxy, { method: "POST" }, "round")).text).toBe("round");
  });

  it("can be on streams that are no sockets", async () => {
    // (as light-my-request and serverless-http do)
    const req: any = new http.IncomingMessage(new Readable({ read() {} }) as any);
    req.method = "GET";
    const res: any = new http.ServerResponse(req);
    const sent: string[] = [];
    const socket: any = new Writable({
      write(chunk: any, _encoding: any, done: () => void) {
        sent.push(String(chunk));
        done();
      },
    });
    res.assignSocket(socket);
    res.sendDate = false;
    res.setHeader("x-a", "1");
    res.end("body");
    await new Promise((resolve) => res.on("finish", resolve));
    expect(sent.join("")).toMatch(/^HTTP\/1\.1 200 OK\r\nx-a: 1\r\n(.*\r\n)*\r\nbody$/);
  });

  it("refuse what comes after the end", async () => {
    const errors: string[] = [];
    const server = await serve((_req, res) => {
      res.on("error", (error: any) => errors.push(error.code));
      res.end("a");
      res.write("b");
      for (const late of [() => res.setHeader("a", "b"), () => res.writeHead(200)]) {
        try {
          late();
        } catch (error: any) {
          errors.push(error.code);
        }
      }
    });
    expect((await ask(server)).text).toBe("a");
    await settled();
    expect(errors.sort()).toEqual(["ERR_HTTP_HEADERS_SENT", "ERR_HTTP_HEADERS_SENT", "ERR_STREAM_WRITE_AFTER_END"]);
  });
});

describe("a request that doesn't get to its end", () => {
  const failure = (req: any) => new Promise<any>((resolve) => req.on("error", resolve));

  it("is refused when nothing listens", async () => {
    const server = await serve();
    const options = to(server);
    await new Promise((resolve) => server.close(resolve));
    const error = await failure(http.get(options));
    expect([error.code, error.syscall, error.address, error.port]).toEqual(["ECONNREFUSED", "connect", "127.0.0.1", options.port]);
  });

  it("can be given up, before and after the answer", async () => {
    const server = await serve((_req, res) => res.write("a"));
    const early: any = http.get(to(server));
    early.destroy();
    expect(await failure(early)).toMatchObject({ code: "ECONNRESET", message: "socket hang up" });

    const own: any = http.get(to(server));
    own.destroy(new Error("enough"));
    expect((await failure(own)).message).toBe("enough");

    const late: any = http.get(to(server));
    const res: any = await new Promise((resolve) => late.on("response", resolve));
    const aborted = failure(res);
    late.destroy();
    expect(await aborted).toMatchObject({ code: "ECONNRESET", message: "aborted" });
    expect(res.complete).toBe(false);
  });

  it("stops with its signal", async () => {
    const server = await serve(() => {});
    const controller = new AbortController();
    const req: any = http.get(to(server, { signal: controller.signal }));
    setTimeout(() => controller.abort(), 10);
    expect(await failure(req)).toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
  });

  it("is told when nothing happens for a while", async () => {
    const server = await serve(() => {});
    const req: any = http.get(to(server, { timeout: 20 }));
    req.on("timeout", () => req.destroy(new Error("slow")));
    expect((await failure(req)).message).toBe("slow");
  });

  it("is noticed by the server", async () => {
    const closed: unknown[] = [];
    const server = await serve((req, res) => {
      res.write("a");
      req.on("close", () => closed.push("request"));
      res.on("close", () => closed.push("response", res.writableFinished));
    });
    const req: any = http.get(to(server));
    req.on("error", () => {});
    req.on("response", (res: any) => {
      res.on("error", () => {});
      req.destroy();
    });
    await new Promise((resolve) => req.on("close", resolve));
    await settled();
    expect(closed).toContain("response");
    expect(closed).toContain("request");
    expect(closed).toContain(false);
  });

  it("hears of a server that hangs up", async () => {
    const server = await serve((req, res) => {
      if (req.url === "/half") {
        res.writeHead(200, { "Content-Length": "10" });
        res.write("half");
        setTimeout(() => res.destroy(), 10);
      } else {
        req.socket.destroy();
      }
    });
    expect(await failure(http.get(to(server)))).toMatchObject({ code: "ECONNRESET", message: "socket hang up" });
    const res: any = await new Promise((resolve) => http.get(to(server, { path: "/half" }), resolve as any));
    await expect(text(res)).rejects.toMatchObject({ code: "ECONNRESET", message: "aborted" });
  });
});

describe("the options of a request", () => {
  const code = (action: () => unknown) => {
    try {
      action();
    } catch (error: any) {
      return error.code;
    }
  };

  it("are checked", () => {
    expect(code(() => http.request({ path: "/a b" }))).toBe("ERR_UNESCAPED_CHARACTERS");
    expect(code(() => http.request({ method: "A B" }))).toBe("ERR_INVALID_HTTP_TOKEN");
    expect(code(() => http.request({ method: 5 as any }))).toBe("ERR_INVALID_ARG_TYPE");
    expect(code(() => http.request({ protocol: "ftp:" }))).toBe("ERR_INVALID_PROTOCOL");
    expect(code(() => http.request({ hostname: 5 as any }))).toBe("ERR_INVALID_ARG_TYPE");
    expect(code(() => http.request({ agent: {} as any }))).toBe("ERR_INVALID_ARG_TYPE");
    expect(code(() => http.request({ timeout: "1" as any }))).toBe("ERR_INVALID_ARG_TYPE");
    expect(code(() => http.request("no url"))).toBe("ERR_INVALID_URL");
  });

  it("become headers", async () => {
    const server = await serve((req, res) => res.end(JSON.stringify(req.headers)));
    const { port } = server.address();
    const headers = JSON.parse((await ask(server, { method: "POST", auth: "a:b" }, "12")).text);
    expect(headers).toMatchObject({ host: `127.0.0.1:${port}`, authorization: "Basic YTpi", "content-length": "2" });
    const req: any = http.request({ ...to(server), setHost: false });
    expect([req.getHeader("host"), req.method, req.path, req.host, req.protocol]).toEqual([undefined, "GET", "/", "127.0.0.1", "http:"]);
    req.on("error", () => {});
    req.destroy();
  });
});

describe("a request", () => {
  it("says when there is enough to send for now", async () => {
    const server = await serve(async (req, res) => res.end(String((await text(req)).length)));
    const req: any = http.request(to(server, { method: "POST" }));
    const answer = new Promise((resolve) => req.on("response", resolve));
    let written = 0;
    for (let more = true; more; written++) more = req.write("x".repeat(1024));
    expect(req.writableNeedDrain).toBe(true);
    await new Promise<void>((resolve) => req.on("drain", resolve));
    req.end();
    expect(Number(await text(await answer))).toBe(written * 1024);
  });

  it("leaves time for other things, however often a program asks", async () => {
    const server = await serve((_req, res) => res.end("no"));
    let changed = false;
    setTimeout(() => (changed = true), 20);
    while (!changed) await ask(server);
    expect(changed).toBe(true);
  });

  it("that is called off at once only closes", async () => {
    const server = await serve(() => {});
    const events: string[] = [];
    const req: any = http.get(to(server));
    for (const name of ["abort", "error", "close", "socket", "response"]) req.on(name, () => events.push(name));
    req.abort();
    await settled();
    expect(events.sort()).toEqual(["abort", "close"]);
  });
});

describe("the connections of an http server", () => {
  it("are let go when they have nothing to do any more", async () => {
    let answer!: () => void;
    const server = await serve((_req, res) => (answer = () => res.end("done")));
    const asked = ask(server);
    await settled();
    let closed = false;
    server.close(() => (closed = true));
    await settled();
    expect([server.listening, closed]).toEqual([false, false]);
    answer();
    expect((await asked).text).toBe("done");
    await settled();
    expect(closed).toBe(true);
  });

  it("can be cut off", async () => {
    const server = await serve(() => {});
    const failed = ask(server).catch((error) => error.code);
    await settled();
    server.closeAllConnections();
    expect(await failed).toBe("ECONNRESET");
  });

  it("are sockets that say where they come from", async () => {
    const server = await serve((req, res) => {
      const { socket } = req;
      res.end(JSON.stringify([socket instanceof net.Socket, socket === res.socket, socket.remoteAddress, socket.localPort, typeof socket.remotePort]));
    });
    expect(JSON.parse((await ask(server)).text)).toEqual([true, true, "127.0.0.1", server.address().port, "number"]);
  });
});

describe("the lists of http", () => {
  it("have every method and status", () => {
    expect(http.METHODS).toContain("QUERY");
    expect(http.METHODS).toEqual([...http.METHODS].sort());
    expect(http.STATUS_CODES[418]).toBe("I'm a Teapot");
    expect(http.STATUS_CODES[511]).toBe("Network Authentication Required");
  });
});
