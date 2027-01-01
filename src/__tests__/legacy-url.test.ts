import { describe, it, expect } from "vitest";
import * as url from "../polyfills/url";
import * as querystring from "../polyfills/querystring";

describe("url.parse", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["http://user:pa%20ss@Example.com:8080/a b?x=1#h", {
      protocol: "http:", slashes: true, auth: "user:pa ss", host: "example.com:8080", port: "8080",
      hostname: "example.com", hash: "#h", search: "?x=1", query: "x=1", pathname: "/a%20b",
      path: "/a%20b?x=1", href: "http://user:pa%20ss@example.com:8080/a%20b?x=1#h",
    }],
    ["//host/path", {
      protocol: null, slashes: null, host: null, hostname: null, pathname: "//host/path", href: "//host/path",
    }],
    ["mailto:a@b.c", {
      protocol: "mailto:", slashes: null, auth: "a", host: "b.c", hostname: "b.c", pathname: null, href: "mailto:a@b.c",
    }],
    ["http://[::1]:80/", {
      host: "[::1]:80", hostname: "::1", port: "80", href: "http://[::1]:80/",
    }],
    ["/just/a/path?q", { protocol: null, host: null, pathname: "/just/a/path", search: "?q", query: "q" }],
  ];
  it.each(cases)("reads %s", (input, expected) => {
    const parsed = url.parse(input);
    expect(parsed).toBeInstanceOf(url.Url);
    expect({ ...parsed }).toMatchObject(expected);
  });

  it("takes the host without a protocol when asked", () => {
    expect({ ...url.parse("//host/path", false, true) }).toMatchObject({ slashes: true, host: "host", pathname: "/path" });
  });
});

describe("url.resolve and url.resolveObject", () => {
  it.each([
    ["/one/two/three", "four", "/one/two/four"],
    ["http://example.com/", "/one", "http://example.com/one"],
    ["http://example.com/one", "/two", "http://example.com/two"],
    ["http://example.com/a/b/c", "../../d?x#y", "http://example.com/d?x#y"],
    ["http://example.com/a?x", "#h", "http://example.com/a?x#h"],
    ["http://example.com/a", "//other/b", "http://other/b"],
    ["mailto:a@b", "c", "mailto:a@c"],
  ])("resolve(%s, %s)", (from, to, expected) => {
    expect(url.resolve(from, to)).toBe(expected);
    expect(url.format(url.resolveObject(from, to) as url.Url)).toBe(expected);
  });
});

describe("the other functions of url", () => {
  it("urlToHttpOptions gives what http.request wants", () => {
    const options = url.urlToHttpOptions(new URL("https://a:b%20c@[::1]:8/p?q#h"));
    expect({ ...options }).toMatchObject({
      protocol: "https:", hostname: "::1", hash: "#h", search: "?q", pathname: "/p", path: "/p?q",
      href: "https://a:b%20c@[::1]:8/p?q#h", port: 8, auth: "a:b c",
    });
  });

  it("domainToASCII and domainToUnicode", () => {
    expect(url.domainToASCII("español.com")).toBe("xn--espaol-zwa.com");
    expect(url.domainToASCII("xn--iñvalid.com")).toBe("");
    expect(url.domainToUnicode("xn--espaol-zwa.com")).toBe("español.com");
  });
});

describe("querystring", () => {
  it("reads and writes as Node does", () => {
    expect({ ...querystring.parse("a=1&a=2&b=%20x+y&&c") }).toEqual({ a: ["1", "2"], b: " x y", c: "" });
    expect({ ...querystring.parse("a:1;b:2", ";", ":") }).toEqual({ a: "1", b: "2" });
    expect({ ...querystring.parse("a=%zz") }).toEqual({ a: "%zz" });
    expect(Object.keys(querystring.parse("a&b&c", undefined, undefined, { maxKeys: 2 }))).toEqual(["a", "b"]);
    expect(querystring.stringify({ a: [1, 2], b: true, c: {}, d: 3n, e: "x y" })).toBe("a=1&a=2&b=true&c=&d=3&e=x%20y");
  });

  it("uses the functions it is given", () => {
    expect({ ...querystring.parse("a=b", undefined, undefined, { decodeURIComponent: (text: string) => `<${text}>` }) })
      .toEqual({ "<a>": "<b>" });
    expect(querystring.stringify({ a: "b" }, undefined, undefined, { encodeURIComponent: (text: string) => `<${text}>` }))
      .toBe("<a>=<b>");
  });

  it("unescapeBuffer leaves bytes that are no escape alone", () => {
    expect([...querystring.unescapeBuffer("%41%zz%42")]).toEqual([0x41, 0x25, 0x7a, 0x7a, 0x42]);
  });
});
