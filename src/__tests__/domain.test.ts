import { afterEach, describe, expect, it } from "vitest";
import domain from "../polyfills/domain";
import { EventEmitter } from "../polyfills/events";

const withErrors = (): { one: ReturnType<typeof domain.create>; errors: any[] } => {
  const one = domain.create();
  const errors: any[] = [];
  one.on("error", (error: unknown) => errors.push(error));
  return { one, errors };
};

afterEach(() => {
  expect(domain.active).toBe(null);
});

describe("domain", () => {
  it("catches what run() throws, and knows when it's active", () => {
    const { one, errors } = withErrors();
    expect(one.run((a: number) => [a, domain.active === one], 1)).toEqual([1, true]);
    const failure = new Error("no");
    one.run(() => {
      throw failure;
    });
    expect(errors).toEqual([failure]);
    expect(errors[0]).toMatchObject({ domain: one, domainThrown: true });
    expect(Object.keys(errors[0])).toEqual([]);
  });

  it("throws on without a listener", () => {
    expect(() =>
      domain.create().run(() => {
        throw new Error("no");
      }),
    ).toThrow("no");
  });

  it("binds and intercepts callbacks", () => {
    const { one, errors } = withErrors();
    const self = { bound: one.bind(function (this: unknown, a: number) { return [this, a]; }) };
    expect(self.bound(1)).toEqual([self, 1]);
    one.bind(() => { throw new Error("bound"); })();
    const callback = one.intercept((data: string) => data.toUpperCase());
    expect(callback(null, "x")).toBe("X");
    callback(new Error("first argument"));
    expect(errors.map((error) => error.message)).toEqual(["bound", "first argument"]);
  });

  it("gets the errors of its emitters that nobody listens to", () => {
    const { one, errors } = withErrors();
    const emitter = new EventEmitter();
    one.add(emitter);
    expect(one.members).toEqual([emitter]);
    emitter.emit("error", new Error("a"));
    expect(errors[0]).toMatchObject({ message: "a", domainEmitter: emitter, domainThrown: false });
    one.remove(emitter);
    expect(one.members).toEqual([]);
    expect(emitter.listenerCount("error")).toBe(0);
  });

  it("can be entered inside another one", () => {
    const outer = domain.create();
    const inner = domain.createDomain();
    outer.enter();
    inner.enter();
    expect(domain.active).toBe(inner);
    outer.exit();
    expect(domain.active).toBe(null);
    expect(inner).toBeInstanceOf(domain.Domain);
    expect(inner).toBeInstanceOf(EventEmitter);
  });
});
