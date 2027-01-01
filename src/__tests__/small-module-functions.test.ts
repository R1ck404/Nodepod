import { describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import * as repl from "../polyfills/repl";
import * as sea from "../polyfills/sea";
import * as vm from "../polyfills/vm";
import * as workers from "../polyfills/worker_threads";
import { ScriptEngine } from "../script-engine";

describe("repl", () => {
  it("has a writer that takes options", () => {
    expect(repl.writer({ a: [1] })).toBe("{ a: [ 1 ] }");
    expect(repl.writer.options).toMatchObject({ showProxy: true });
  });

  it("knows valid code", () => {
    expect(repl.isValidSyntax("const a = 1")).toBe(true);
    expect(repl.isValidSyntax("const = 1")).toBe(false);
  });
});

describe("sea", () => {
  it("says that this isn't a packed program", () => {
    expect(sea.isSea()).toBe(false);
    for (const read of [() => sea.getAsset("a"), () => sea.getRawAsset("a"), () => sea.getAssetKeys()]) {
      expect(read).toThrow(expect.objectContaining({ code: "ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION" }));
    }
    expect(() => sea.getAsset(1 as never)).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
  });
});

describe("vm.createScript", () => {
  it("makes a Script", () => {
    const script = vm.createScript("1 + 1");
    expect(script).toBeInstanceOf(vm.Script);
    expect(script.runInThisContext()).toBe(2);
  });
});

describe("stream/web", () => {
  it("has the browser's classes", () => {
    const { exports } = new ScriptEngine(new MemoryVolume()).execute(
      `const web = require("stream/web");
       module.exports = Object.keys(web).filter((name) => web[name] !== globalThis[name]);`,
      "/app/a.js",
    );
    expect(exports).toEqual([]);
  });
});

describe("worker_threads", () => {
  it("keeps what is marked from being transferred", () => {
    const { port1, port2 } = new workers.MessageChannel();
    const buffer = new ArrayBuffer(4);
    expect(workers.isMarkedAsUntransferable(buffer)).toBe(false);
    workers.markAsUntransferable(buffer);
    expect(workers.isMarkedAsUntransferable(buffer)).toBe(true);
    expect(() => port1.postMessage(buffer, [buffer])).toThrow("Cannot transfer object of unsupported type.");
    expect(buffer.byteLength).toBe(4);
    port1.close();
    port2.close();
  });

  it("keeps data for new threads", () => {
    workers.setEnvironmentData("key", { a: 1 });
    expect(workers.getEnvironmentData("key")).toEqual({ a: 1 });
    workers.setEnvironmentData("key", undefined);
    expect(workers.getEnvironmentData("key")).toBe(undefined);
    expect(workers.resourceLimits).toEqual({});
    expect(workers.isInternalThread).toBe(false);
  });
});
