import { describe, it, expect } from "vitest";
import * as util from "../polyfills/util";

describe("util.parseEnv", () => {
  it("reads quotes, exports, comments and line breaks like Node", () => {
    const text = [
      "A=1",
      "  B = spaced value  # comment",
      "export C='single # kept'",
      'D="line\\nbreak"',
      "E='line\\nkept'",
      "F=`back \"and\" 'forth'`",
      'G="over',
      'two lines"',
      "# H=hidden",
      "I=",
      "no equals sign",
      "J=a=b",
      "A=2",
    ].join("\n");
    expect({ ...util.parseEnv(text) }).toEqual({
      A: "2",
      B: "spaced value",
      C: "single # kept",
      D: "line\nbreak",
      E: "line\\nkept",
      F: "back \"and\" 'forth'",
      G: "over\ntwo lines",
      I: "",
      J: "a=b",
    });
  });

  it("keeps windows line ends out of the values", () => {
    expect({ ...util.parseEnv("A=1\r\nB='2'\r\n") }).toEqual({ A: "1", B: "2" });
  });

  it("only takes a string", () => {
    expect(() => util.parseEnv(5 as never)).toThrow(
      expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }),
    );
  });
});

describe("util.MIMEType", () => {
  it("parses and prints as the standard says", () => {
    const mime = new util.MIMEType('text/HTML; Charset="utf-8"; q="a b"; q=second');
    expect([mime.type, mime.subtype, mime.essence]).toEqual(["text", "html", "text/html"]);
    expect([...mime.params]).toEqual([["charset", "utf-8"], ["q", "a b"]]);
    expect(String(mime)).toBe('text/html;charset=utf-8;q="a b"');
    expect(JSON.stringify({ mime })).toBe('{"mime":"text/html;charset=utf-8;q=\\"a b\\""}');
  });

  it("can be changed, and checks what it gets", () => {
    const mime = new util.MIMEType("text/plain");
    mime.type = "Application";
    mime.subtype = "JSON";
    mime.params.set("v", "1");
    expect(String(mime)).toBe("application/json;v=1");
    mime.params.delete("v");
    expect(mime.params.has("v")).toBe(false);
    expect(mime.params.get("v")).toBe(null);
    for (const change of [
      () => { mime.type = "a b"; },
      () => { mime.subtype = ""; },
      () => mime.params.set("bad name", "x"),
      () => mime.params.set("x", "\n"),
      () => new util.MIMEType("text"),
      () => new util.MIMEType("/plain"),
    ]) {
      expect(change).toThrow(expect.objectContaining({ code: "ERR_INVALID_MIME_SYNTAX" }));
    }
    expect(String(mime)).toBe("application/json");
  });
});

describe("the system errors of util", () => {
  it("knows the name and the message of a number", () => {
    const map = util.getSystemErrorMap();
    const number = [...map].find(([, [name]]) => name === "ENOENT")![0];
    expect(number).toBeLessThan(0);
    expect(map.get(number)).toEqual(["ENOENT", "no such file or directory"]);
    expect(util.getSystemErrorName(number)).toBe("ENOENT");
    expect(util.getSystemErrorMessage(number)).toBe("no such file or directory");
  });

  it("refuses a number that can't be one", () => {
    expect(() => util.getSystemErrorName(1)).toThrow(
      expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }),
    );
    expect(() => util.getSystemErrorName("-2" as never)).toThrow(
      expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }),
    );
  });
});

describe("util.diff", () => {
  it("gives every entry with what happened to it", () => {
    expect(util.diff(["a", "b", "c"], ["a", "c", "d"])).toEqual([
      [0, "a"],
      [1, "b"],
      [0, "c"],
      [-1, "d"],
    ]);
    expect(util.diff("ab", "b")).toEqual([[1, "a"], [0, "b"]]);
    expect(util.diff(["a"], ["a"])).toEqual([[0, "a"]]);
  });
});

describe("util.getCallSites", () => {
  it("starts at the function that asks", () => {
    function inner() {
      return util.getCallSites(2);
    }
    function outer() {
      return inner();
    }
    const sites = outer();
    expect(sites.map((site) => site.functionName)).toEqual(["inner", "outer"]);
    for (const site of sites) {
      expect(site.scriptName).toContain("util-node-functions");
      expect(site.lineNumber).toBeGreaterThan(0);
      expect(site.columnNumber).toBeGreaterThan(0);
    }
  });

  it("checks the number of sites", () => {
    expect(util.getCallSites(1)).toHaveLength(1);
    expect(() => util.getCallSites(201)).toThrow(
      expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }),
    );
  });
});

describe("util.aborted", () => {
  it("waits for the signal", async () => {
    const controller = new AbortController();
    let done = false;
    const waiting = util.aborted(controller.signal, {}).then(() => { done = true; });
    await null;
    expect(done).toBe(false);
    controller.abort();
    await waiting;
    expect(done).toBe(true);
    await util.aborted(controller.signal, {});
  });

  it("rejects what isn't a signal", async () => {
    await expect(util.aborted({} as never, {})).rejects.toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
  });
});

describe("util.types", () => {
  it("tells real ones from lookalikes", () => {
    const { types } = util;
    expect(types.isPromise(Promise.resolve())).toBe(true);
    expect(types.isPromise({ then() {} })).toBe(false);
    expect(types.isMap(new Map())).toBe(true);
    expect(types.isMap(Object.create(Map.prototype))).toBe(false);
    expect(types.isDate({ [Symbol.toStringTag]: "Date" })).toBe(false);
    expect(types.isGeneratorFunction(async function* () {})).toBe(true);
    expect(types.isGeneratorObject((async function* () {})())).toBe(true);
    expect(types.isAsyncFunction(async function* () {})).toBe(true);
    expect(types.isBoxedPrimitive(Object(Symbol()))).toBe(true);
    expect(types.isAnyArrayBuffer(new SharedArrayBuffer(1))).toBe(true);
    expect(types.isArrayBuffer(new SharedArrayBuffer(1))).toBe(false);
    expect(types.isMapIterator(new Map().entries())).toBe(true);
    expect(types.isSetIterator(new Map().entries())).toBe(false);
    expect(types.isUint8Array(new Uint8ClampedArray(1))).toBe(false);
  });

  it("leaves lastIndex of a regular expression alone", () => {
    const pattern = /a/g;
    pattern.lastIndex = 3;
    expect(util.types.isRegExp(pattern)).toBe(true);
    expect(pattern.lastIndex).toBe(3);
  });
});

describe("util.toUSVString", () => {
  it("replaces halves of a character", () => {
    expect(util.toUSVString("a\ud800b")).toBe("a\ufffdb");
    expect(util.toUSVString("\ud83d\ude00")).toBe("\ud83d\ude00");
  });
});
