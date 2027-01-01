import { afterEach, describe, expect, it } from "vitest";
import * as http from "../polyfills/http";
import * as net from "../polyfills/net";
import { Duplex } from "../polyfills/stream";
import * as tls from "../polyfills/tls";

// (every one of these passes with Node's own modules too)

const servers: any[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function track(server: any): any {
  servers.push(server);
  return server;
}

const event = (emitter: any, name: string) => new Promise<any>((resolve) => emitter.once(name, resolve));

/** A server, and both ends of a connection to it: with a response that is under way. */
async function pair(): Promise<[server: any, client: any, accepted: any, response: any]> {
  const server = track(http.createServer());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const served = new Promise<any>((resolve) => server.on("request", (_req: any, res: any) => resolve(res)));
  const request: any = http.get({ host: "127.0.0.1", port: server.address().port, agent: false });
  request.on("error", () => {});
  request.on("response", (res: any) => res.on("error", () => {}).resume());
  const response = await served;
  const { socket } = response;
  response.write("a");
  await event(request, "response");
  return [server, request.socket, socket, response];
}

describe("server.listen", () => {
  it("takes a port as text, in options, or none", async () => {
    const probe = track(net.createServer());
    probe.listen();
    await event(probe, "listening");
    const { port } = probe.address();
    expect(typeof port).toBe("number");
    await new Promise((resolve) => probe.close(resolve));

    const server = track(http.createServer());
    await new Promise<void>((resolve) => server.listen(String(port), resolve));
    expect(server.address().port).toBe(port);
    await new Promise((resolve) => server.close(resolve));

    await new Promise<void>((resolve) => server.listen({ port, host: "127.0.0.1" }, resolve));
    expect(server.address()).toEqual({ address: "127.0.0.1", family: "IPv4", port });
    expect(server.listening).toBe(true);
  });

  it("refuses what isn't a port, and a second time", async () => {
    const server = track(net.createServer());
    const code = (...args: any[]) => {
      try {
        server.listen(...args);
      } catch (error: any) {
        return error.code;
      }
    };
    expect(code(70000)).toBe("ERR_SOCKET_BAD_PORT");
    expect(code({ port: -1 })).toBe("ERR_SOCKET_BAD_PORT");
    expect(code({})).toBe("ERR_INVALID_ARG_VALUE");
    server.listen(0);
    await event(server, "listening");
    expect(code(0)).toBe("ERR_SERVER_ALREADY_LISTEN");
  });

  it("tells that a port is taken", async () => {
    const first = track(http.createServer());
    await new Promise<void>((resolve) => first.listen(0, "127.0.0.1", resolve));
    const second: any = http.createServer();
    const { port } = first.address();
    second.listen(port, "127.0.0.1");
    expect(await event(second, "error")).toMatchObject({ code: "EADDRINUSE", syscall: "listen", address: "127.0.0.1", port });
  });

  it("stops with its signal", async () => {
    const controller = new AbortController();
    const server = track(net.createServer());
    server.listen({ port: 0, signal: controller.signal });
    await event(server, "listening");
    controller.abort();
    await event(server, "close");
    expect(server.listening).toBe(false);
  });
});

describe("server.close", () => {
  it("waits for the connections there are", async () => {
    const [server, client, socket] = await pair();
    expect(await new Promise((resolve) => server.getConnections((_error: any, count: number) => resolve(count)))).toBe(1);
    let closed = false;
    server.close(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([server.listening, closed]).toEqual([false, false]);
    socket.destroy();
    client.destroy();
    await event(server, "close");
    expect(closed).toBe(true);
  });

  it("says when there is nothing to close", async () => {
    const error = await new Promise<any>((resolve) => net.createServer().close(resolve as any));
    expect(error.code).toBe("ERR_SERVER_NOT_RUNNING");
  });
});

describe("a socket", () => {
  it("tells when nothing happened for a while, and only then", async () => {
    const [, client, accepted, response] = await pair();
    let timeouts = 0;
    client.setTimeout(60, () => timeouts++);
    expect(client.timeout).toBe(60);
    const busy = setInterval(() => response.write("a"), 15);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(timeouts).toBe(0);
    clearInterval(busy);
    await event(client, "timeout");
    expect([timeouts, client.destroyed]).toEqual([1, false]);
    client.destroy();
    accepted.destroy();
  });

  it("has its error before it closes", async () => {
    const [, client, accepted] = await pair();
    const events: string[] = [];
    client.on("close", (hadError: boolean) => events.push(`close ${hadError}`));
    client.on("error", (error: Error) => events.push(error.message));
    client.destroy(new Error("enough"));
    await event(client, "close");
    expect(events).toEqual(["enough", "close true"]);
    accepted.destroy();
  });
});

describe("tls.TLSSocket", () => {
  it("knows the stream it was made on", () => {
    // (http2-wrapper, of got, takes the class of that from a socket it makes)
    const stream = new Duplex({ read() {}, write(_chunk: any, _encoding: any, done: () => void) { done(); } });
    const socket: any = new tls.TLSSocket(stream as any);
    expect(socket._handle._parentWrap.stream).toBe(stream);
    expect(socket._handle._parentWrap).toBeInstanceOf(net.Socket);
    stream.destroy();
  });
});
