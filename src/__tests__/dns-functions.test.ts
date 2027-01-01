import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import * as dns from "../polyfills/dns";

const code = (code: string) => expect.objectContaining({ code });

// what the DNS server answers: [record type, data] by name and asked type
const RECORDS: Record<string, Array<[number, string]>> = {
  "example.com 1": [[1, "93.184.216.34"]],
  "example.com 28": [[28, "2606:2800::1"]],
  "example.com 15": [[15, "10 mail.example.com."]],
  "example.com 16": [[16, '"v=spf1 -all" "two \\"quoted\\""']],
  "example.com 6": [[6, "ns.example.com. host.example.com. 7 3600 600 86400 300"]],
  "example.com 257": [[257, '0 issue "ca.example"']],
  "example.com 255": [[1, "93.184.216.34"], [15, "0 ."], [16, '"text"']],
  "_x._tcp.example.com 33": [[33, "5 1 8080 host.example.com."]],
  "www.example.com 1": [[5, "example.com."], [1, "93.184.216.34"]],
  "8.8.8.8.in-addr.arpa 12": [[12, "dns.example."]],
  "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.1.0.2.ip6.arpa 12": [[12, "six.example."]],
};

beforeEach(() => {
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { searchParams } = new URL(url);
    const name = searchParams.get("name")!;
    if (name === "offline.example") throw new TypeError("Failed to fetch");
    await new Promise((resolve) => setTimeout(resolve, 5));
    init?.signal?.throwIfAborted();
    const found = RECORDS[`${name} ${searchParams.get("type")}`];
    const known = Object.keys(RECORDS).some((key) => key.startsWith(`${name} `));
    return Response.json({
      Status: found || known ? 0 : 3,
      Answer: found?.map(([type, data]) => ({ name, type, TTL: 60, data })),
    });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dns.resolve and its kinds", () => {
  it("reads the records as Node gives them", async () => {
    const { promises } = dns;
    expect(await promises.resolve("example.com")).toEqual(["93.184.216.34"]);
    expect(await promises.resolve4("example.com", { ttl: true })).toEqual([{ address: "93.184.216.34", ttl: 60 }]);
    expect(await promises.resolve6("example.com")).toEqual(["2606:2800::1"]);
    expect(await promises.resolveMx("example.com")).toEqual([{ exchange: "mail.example.com", priority: 10 }]);
    expect(await promises.resolve("example.com", "TXT")).toEqual([["v=spf1 -all", 'two "quoted"']]);
    expect(await promises.resolveCaa("example.com")).toEqual([{ critical: 0, issue: "ca.example" }]);
    expect(await promises.resolveSrv("_x._tcp.example.com")).toEqual([
      { name: "host.example.com", port: 8080, priority: 5, weight: 1 },
    ]);
    expect(await promises.resolveSoa("example.com")).toEqual({
      nsname: "ns.example.com", hostmaster: "host.example.com", serial: 7, refresh: 3600, retry: 600, expire: 86400, minttl: 300,
    });
    expect(await promises.resolveAny("example.com")).toEqual([
      { address: "93.184.216.34", ttl: 60, type: "A" },
      { exchange: "", priority: 0, type: "MX" },
      { entries: ["text"], type: "TXT" },
    ]);
  });

  it("leaves out the names on the way to an address", async () => {
    expect(await dns.promises.resolve4("www.example.com")).toEqual(["93.184.216.34"]);
  });

  it("gives the result to a callback", async () => {
    const result = await new Promise((resolve) => dns.resolve("example.com", "MX", (...args: unknown[]) => resolve(args)));
    expect(result).toEqual([null, [{ exchange: "mail.example.com", priority: 10 }]]);
  });

  it("fails as Node does", async () => {
    await expect(dns.promises.resolveMx("nope.example")).rejects.toMatchObject({
      message: "queryMx ENOTFOUND nope.example", code: dns.NOTFOUND, syscall: "queryMx", hostname: "nope.example",
    });
    await expect(dns.promises.resolveNs("example.com")).rejects.toMatchObject({ code: dns.NODATA });
    await expect(dns.promises.resolve4("offline.example")).rejects.toMatchObject({ code: dns.CONNREFUSED });
    expect(() => dns.resolve("example.com", "FOO" as never, () => {})).toThrow(code("ERR_INVALID_ARG_VALUE"));
    expect(() => dns.resolveMx("example.com", undefined as never)).toThrow(code("ERR_INVALID_ARG_TYPE"));
  });

  it("finds the name of an address", async () => {
    expect(await dns.promises.reverse("8.8.8.8")).toEqual(["dns.example"]);
    expect(await dns.promises.reverse("2010::1")).toEqual(["six.example"]);
    expect(await dns.promises.lookupService("127.0.0.1", 80)).toEqual({ hostname: "localhost", service: "http" });
    expect(() => dns.promises.lookupService("x", 80)).toThrow(code("ERR_INVALID_ARG_VALUE"));
  });
});

describe("dns.lookup", () => {
  it("knows addresses and this machine without asking", async () => {
    vi.stubGlobal("fetch", () => {
      throw new Error("asked");
    });
    expect(await dns.promises.lookup("1.2.3.4")).toEqual({ address: "1.2.3.4", family: 4 });
    expect(await dns.promises.lookup("::2", { all: true })).toEqual([{ address: "::2", family: 6 }]);
    expect(await dns.promises.lookup("localhost", 4)).toEqual({ address: "127.0.0.1", family: 4 });
  });

  it("gives the addresses in the order that was asked", async () => {
    const both = [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800::1", family: 6 },
    ];
    expect(await dns.promises.lookup("example.com", { all: true, order: "ipv4first" })).toEqual(both);
    expect(await dns.promises.lookup("example.com", { all: true, order: "ipv6first" })).toEqual(both.reverse());
    expect(await dns.promises.lookup("example.com", { family: 6 })).toEqual({ address: "2606:2800::1", family: 6 });
  });

  it("fails as Node does", async () => {
    await expect(dns.promises.lookup("nope.example")).rejects.toMatchObject({
      message: "getaddrinfo ENOTFOUND nope.example", code: "ENOTFOUND", syscall: "getaddrinfo",
    });
    expect(() => dns.lookup("a", { family: 5 } as never, () => {})).toThrow(code("ERR_INVALID_ARG_VALUE"));
  });
});

describe("dns.Resolver", () => {
  it("has its own servers", () => {
    const resolver = new dns.Resolver();
    const before = dns.getServers();
    resolver.setServers(["1.1.1.1", "8.8.8.8:5353", "[::1]:54"]);
    expect(resolver.getServers()).toEqual(["1.1.1.1", "8.8.8.8:5353", "[::1]:54"]);
    expect(dns.getServers()).toEqual(before);
    expect(() => resolver.setServers(["x"])).toThrow(code("ERR_INVALID_IP_ADDRESS"));
  });

  it("can cancel its questions", async () => {
    const resolver = new dns.promises.Resolver();
    const question = resolver.resolve4("example.com");
    resolver.cancel();
    await expect(question).rejects.toMatchObject({ code: "ECANCELLED" });
    expect(await resolver.resolve4("example.com")).toEqual(["93.184.216.34"]);
  });
});
