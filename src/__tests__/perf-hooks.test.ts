import { describe, it, expect } from "vitest";
import * as native from "node:perf_hooks";
import {
  createHistogram,
  installHostPerformanceExtensions,
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
} from "../polyfills/perf_hooks";

describe("perf_hooks", () => {
  it("preserves monotonic host time and native mark/measure entries", () => {
    expect(Math.abs(performance.now() - globalThis.performance.now())).toBeLessThan(100);
    expect(performance.timeOrigin).toBe(globalThis.performance.timeOrigin);
    performance.mark("nodepod-perf-start");
    performance.mark("nodepod-perf-end");
    performance.measure("nodepod-perf-measure", "nodepod-perf-start", "nodepod-perf-end");
    expect(performance.getEntriesByName("nodepod-perf-measure")[0].duration).toBeGreaterThanOrEqual(0);
    performance.clearMarks("nodepod-perf-start");
    performance.clearMarks("nodepod-perf-end");
    performance.clearMeasures("nodepod-perf-measure");
  });

  it("retains a host's existing resource timing implementation", () => {
    const before = (globalThis.performance as any).markResourceTiming;
    installHostPerformanceExtensions();
    if (before) expect((globalThis.performance as any).markResourceTiming).toBe(before);
    expect(typeof (globalThis.performance as any).markResourceTiming).toBe("function");
  });
  it("has eventLoopUtilization, of which a browser knows nothing", () => {
    // (hapi asks for it)
    expect(performance.eventLoopUtilization()).toEqual({ idle: 0, active: 0, utilization: 0 });
  });
  it("exposes markResourceTiming for undici", () => {
    expect(typeof performance.markResourceTiming).toBe("function");
    expect(() =>
      performance.markResourceTiming(
        {},
        "http://localhost/",
        "fetch",
        globalThis,
        "",
        {},
        200,
      ),
    ).not.toThrow();
  });
});

describe("PerformanceObserver", () => {
  it("gets the entries of the types it asked for", async () => {
    installHostPerformanceExtensions();
    const seen: string[] = [];
    const observer = new PerformanceObserver((list, self) => {
      expect(self).toBe(observer);
      for (const entry of list.getEntries()) seen.push(`${entry.entryType} ${entry.name}`);
    });
    observer.observe({ entryTypes: ["mark", "function"] });
    performance.mark("seen-1");
    performance.measure("not-seen", "seen-1");
    const add = performance.timerify(function addThem(a: number, b: number) {
      return a + b;
    });
    expect(add(1, 2)).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seen).toEqual(["mark seen-1", "function addThem"]);
    observer.disconnect();
    performance.mark("after");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seen).toHaveLength(2);
    performance.clearMarks();
    performance.clearMeasures();
  });

  it("says which types there are and checks its arguments", () => {
    expect(PerformanceObserver.supportedEntryTypes).toEqual(["function", "mark", "measure", "resource"]);
    expect(() => new PerformanceObserver(undefined as never)).toThrow(
      expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }),
    );
    expect(() => new PerformanceObserver(() => {}).observe({} as never)).toThrow(
      expect.objectContaining({ code: "ERR_MISSING_ARGS" }),
    );
  });
});

describe("histograms", () => {
  it("count as Node's do", () => {
    const mine = createHistogram();
    const node = native.createHistogram();
    for (let i = 1; i < 3000; i++) {
      const value = Math.round((Math.sin(i) + 1.1) * i * 97);
      mine.record(value);
      node.record(value);
    }
    for (const name of ["count", "min", "max", "mean", "stddev", "exceeds"] as const) {
      expect(mine[name]).toBeCloseTo(node[name], 6);
    }
    for (const percentile of [0.01, 1, 25, 50, 75, 90, 99, 99.9, 100]) {
      expect(mine.percentile(percentile)).toBe(node.percentile(percentile));
    }
    expect([...mine.percentiles]).toEqual([...node.percentiles]);
    mine.reset();
    expect(mine.count).toBe(0);
  });

  it("only record whole positive numbers", () => {
    const histogram = createHistogram();
    expect(() => histogram.record(0)).toThrow(expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }));
    expect(() => histogram.record("1" as never)).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
  });

  it("follow the event loop's delay", async () => {
    const histogram = monitorEventLoopDelay({ resolution: 5 });
    expect(histogram.enable()).toBe(true);
    expect(histogram.enable()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(histogram.disable()).toBe(true);
    expect(histogram.count).toBeGreaterThan(0);
    expect(histogram.max).toBeGreaterThan(0);
  });
});
