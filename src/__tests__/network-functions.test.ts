import { describe, it, expect } from "vitest";
import * as http from "../polyfills/http";
import * as net from "../polyfills/net";
import * as tls from "../polyfills/tls";

const code = (code: string) => expect.objectContaining({ code });

describe("http.OutgoingMessage", () => {
  it("keeps headers under any case, with the name as it was given", () => {
    const message = new http.OutgoingMessage();
    expect(message.setHeader("X-One", 1)).toBe(message);
    message.setHeader("Set-Cookie", ["a=1", "b=2"]);
    expect(message.getHeader("x-ONE")).toBe(1);
    expect(message.hasHeader("SET-cookie")).toBe(true);
    expect(message.getHeaderNames()).toEqual(["x-one", "set-cookie"]);
    expect(message.getRawHeaderNames()).toEqual(["X-One", "Set-Cookie"]);
    expect({ ...message.getHeaders() }).toEqual({ "x-one": 1, "set-cookie": ["a=1", "b=2"] });
    message.removeHeader("X-ONE");
    expect(message.getHeader("X-One")).toBeUndefined();
  });

  it("adds to a header that is there already", () => {
    const message = new http.OutgoingMessage();
    message.appendHeader("List", "a").appendHeader("list", ["b", "c"]);
    expect(message.getHeader("list")).toEqual(["a", "b", "c"]);
  });

  it("takes the headers of a Headers object or a Map", () => {
    const message = new http.OutgoingMessage();
    const headers = new Headers([["q", "1"], ["set-cookie", "a=1"], ["set-cookie", "b=2"]]);
    message.setHeaders(headers);
    message.setHeaders(new Map([["Map", "2"]]));
    expect({ ...message.getHeaders() }).toEqual({ q: "1", "set-cookie": ["a=1", "b=2"], map: "2" });
    expect(() => message.setHeaders({ a: "1" } as never)).toThrow(code("ERR_INVALID_ARG_TYPE"));
  });

  it("refuses names and values that can't be sent", () => {
    const message = new http.OutgoingMessage();
    expect(() => message.setHeader("a b", "c")).toThrow(code("ERR_INVALID_HTTP_TOKEN"));
    expect(() => message.setHeader("a", "b\r\nc: d")).toThrow(code("ERR_INVALID_CHAR"));
    expect(() => message.setHeader("a", undefined as never)).toThrow(code("ERR_HTTP_INVALID_HEADER_VALUE"));
    expect(() => http.validateHeaderName("a b")).toThrow('Header name must be a valid HTTP token ["a b"]');
    expect(() => http.validateHeaderValue("x", "€")).toThrow('Invalid character in header content ["x"]');
    expect(http.validateHeaderValue("x", "é")).toBeUndefined();
  });

  it("is what requests and responses are made from", async () => {
    let response: http.ServerResponse | undefined;
    const server = http.createServer((request, res) => {
      response = res;
      res.setHeader("X-List", ["1", "2"]);
      res.setHeader("X-Number", 5);
      res.appendHeader("Set-Cookie", "a=1");
      res.appendHeader("Set-Cookie", "b=2");
      res.end(JSON.stringify([request.headers["x-arr"], request.headers["cookie"], request.headers["authorization"]]));
    });
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const { port } = server.address() as { port: number };
    const [headers, body, request] = await new Promise<[any, string, any]>((resolve, reject) => {
      const req: any = http.request({ hostname: "localhost", port, path: "/", auth: "user:pass" } as never, (res: any) => {
        let text = "";
        res.on("data", (chunk: unknown) => (text += chunk));
        res.on("end", () => resolve([res.headers, text, req]));
      });
      req.on("error", reject);
      req.setHeader("X-Arr", ["a", "b"]);
      req.setHeader("Cookie", ["c=1", "d=2"]);
      req.end();
    });
    server.close();
    expect(JSON.parse(body)).toEqual(["a, b", "c=1; d=2", "Basic dXNlcjpwYXNz"]);
    expect(headers).toMatchObject({ "x-number": "5", "set-cookie": ["a=1", "b=2"], "x-list": "1, 2" });
    expect(request).toBeInstanceOf(http.OutgoingMessage);
    expect(response).toBeInstanceOf(http.OutgoingMessage);
    expect(() => response!.setHeader("late", "1")).toThrow(code("ERR_HTTP_HEADERS_SENT"));
  });
});

describe("net.SocketAddress", () => {
  it("holds an address, with defaults", () => {
    const { address, port, family, flowlabel } = new net.SocketAddress();
    expect([address, port, family, flowlabel]).toEqual(["127.0.0.1", 0, "ipv4", 0]);
    expect(new net.SocketAddress({ family: "ipv6" }).address).toBe("::");
    expect(net.SocketAddress.isSocketAddress(new net.SocketAddress())).toBe(true);
    expect(net.SocketAddress.isSocketAddress({ address, port, family, flowlabel })).toBe(false);
  });

  it.each([
    ["2001:0DB8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    ["::ffff:1.2.3.4", "::ffff:1.2.3.4"],
    ["::1.2.3.4", "::1.2.3.4"],
    ["::ffff", "::ffff"],
    ["::1:2:3", "::1:2:3"],
  ])("writes %s as %s", (given, written) => {
    expect(new net.SocketAddress({ address: given, family: "ipv6" }).address).toBe(written);
  });

  it("refuses what isn't an address", () => {
    expect(() => new net.SocketAddress({ address: "x" })).toThrow(code("ERR_INVALID_ADDRESS"));
    expect(() => new net.SocketAddress({ address: "::1" })).toThrow(code("ERR_INVALID_ADDRESS"));
    expect(() => new net.SocketAddress({ port: 70000 })).toThrow(code("ERR_SOCKET_BAD_PORT"));
    expect(() => new net.SocketAddress({ family: "x" as never })).toThrow(code("ERR_INVALID_ARG_VALUE"));
  });

  it("can be used in a BlockList", () => {
    const list = new net.BlockList();
    list.addAddress(new net.SocketAddress({ address: "1.2.3.4" }));
    expect(list.check("1.2.3.4")).toBe(true);
    expect(list.check(new net.SocketAddress({ address: "1.2.3.5" }))).toBe(false);
  });
});

describe("the settings of net for hosts with several addresses", () => {
  it("can be changed and read", () => {
    expect(net.getDefaultAutoSelectFamily()).toBe(true);
    net.setDefaultAutoSelectFamily(false);
    expect(net.getDefaultAutoSelectFamily()).toBe(false);
    net.setDefaultAutoSelectFamily(true);
    const before = net.getDefaultAutoSelectFamilyAttemptTimeout();
    net.setDefaultAutoSelectFamilyAttemptTimeout(5);
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(10);
    net.setDefaultAutoSelectFamilyAttemptTimeout(before);
    expect(() => net.setDefaultAutoSelectFamily(1 as never)).toThrow(code("ERR_INVALID_ARG_TYPE"));
  });
});

describe("tls.checkServerIdentity", () => {
  const check = (host: string, cert: object) => tls.checkServerIdentity(host, cert as never) as any;

  it.each([
    ["a.com", { subject: { CN: "a.com" } }],
    ["a.com.", { subject: { CN: "A.com" } }],
    ["www.a.com", { subject: { CN: ["b.com", "*.a.com"] } }],
    ["www.a.com", { subject: {}, subjectaltname: "DNS:b.com, DNS:w*.a.com" }],
    ["::1", { subject: {}, subjectaltname: "IP Address:0:0:0:0:0:0:0:1" }],
  ])("accepts %s for %j", (host, cert) => {
    expect(check(host, cert)).toBeUndefined();
  });

  it.each([
    ["a.com", { subject: { CN: "b.com" } }, "Host: a.com. is not cert's CN: b.com"],
    ["a.com", { subject: { CN: "*.com" } }, "Host: a.com. is not cert's CN: *.com"],
    ["x.y.a.com", { subject: { CN: "*.a.com" } }, "Host: x.y.a.com. is not cert's CN: *.a.com"],
    // the common name doesn't count next to alternative names
    ["a.com", { subject: { CN: "a.com" }, subjectaltname: "DNS:b.com" }, "Host: a.com. is not in the cert's altnames: DNS:b.com"],
    ["1.1.1.1", { subject: { CN: "1.1.1.1" } }, "IP: 1.1.1.1 is not in the cert's list: "],
    ["a.com", { subject: {} }, "Cert does not contain a DNS name"],
    // a name with the separator in it must not pass for two names
    ["a.com", { subject: {}, subjectaltname: 'DNS:"b.com, DNS:a.com"' }, 'Host: a.com. is not in the cert\'s altnames: DNS:"b.com, DNS:a.com"'],
  ])("refuses %s for %j", (host, cert, reason) => {
    const error = check(host, cert);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID", reason, host, cert });
    expect(error.message).toBe(`Hostname/IP does not match certificate's altnames: ${reason}`);
  });
});

describe("the other functions of tls", () => {
  it("writes protocols as TLS sends them", () => {
    const out: { ALPNProtocols?: Uint8Array } = {};
    tls.convertALPNProtocols(["h2", "http/1.1"], out as never);
    expect(Array.from(out.ALPNProtocols!)).toEqual([2, 104, 50, 8, ...new TextEncoder().encode("http/1.1")]);
    const given = new Uint8Array([2, 104, 50]);
    tls.convertALPNProtocols(given, out as never);
    given[0] = 9;
    expect(Array.from(out.ALPNProtocols!)).toEqual([2, 104, 50]);
    expect(() => tls.convertALPNProtocols(["a".repeat(256)], out as never)).toThrow(code("ERR_OUT_OF_RANGE"));
  });

  it("checks the versions of a context", () => {
    expect(tls.createSecureContext()).toBeInstanceOf(tls.SecureContext);
    expect(tls.createSecureContext({ minVersion: "TLSv1.2" })).toHaveProperty("context");
    expect(() => tls.createSecureContext({ minVersion: "x" as never })).toThrow(code("ERR_TLS_INVALID_PROTOCOL_VERSION"));
    expect(() => tls.createSecureContext({ maxVersion: "TLSv1.3", secureProtocol: "TLSv1_2_method" })).toThrow(
      code("ERR_TLS_PROTOCOL_VERSION_CONFLICT"),
    );
  });

  it("names the ciphers", () => {
    expect(tls.getCiphers()).toContain("tls_aes_128_gcm_sha256");
    expect(tls.DEFAULT_CIPHERS).toMatch(/^TLS_AES_256_GCM_SHA384:.*:!CAMELLIA$/);
    expect([tls.CLIENT_RENEG_LIMIT, tls.CLIENT_RENEG_WINDOW]).toEqual([3, 600]);
  });
});

it("makes servers, sockets and agents without `new` too", () => {
  const made = [http.Server(), http.Agent(), net.Server(), net.Socket()] as unknown as object[];
  expect(made.map((object) => object.constructor)).toEqual([http.Server, http.Agent, net.Server, net.Socket]);
});
