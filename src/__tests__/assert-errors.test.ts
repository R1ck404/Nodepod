import { describe, expect, it } from "vitest";
import assert from "../polyfills/assert";
import { inspect } from "../polyfills/util";

// (also passes against Node's own module)
const strict = assert.strict as any;
const thrownBy = (run: () => unknown): any => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("nothing thrown");
};
const messageOf = (run: () => unknown): string => thrownBy(run).message;
const bad = Object.assign(new TypeError("bad thing"), { code: "E1", info: { a: 1 } });
const throwBad = (): never => {
  throw bad;
};

describe("what assert.throws() expects", () => {
  it("can be a function that looks at the error", () => {
    assert.throws(throwBad, (error: any) => error.code === "E1");
    assert.throws(throwBad, function (error: any) {
      return error instanceof TypeError;
    });
    expect(messageOf(() => assert.throws(throwBad, () => false))).toBe(
      'The validation function is expected to return "true". Received false\n\nCaught error:\n\nTypeError: bad thing',
    );
  });

  it("can be a class", () => {
    assert.throws(throwBad, TypeError);
    assert.throws(throwBad, Error);
    expect(messageOf(() => assert.throws(throwBad, RangeError))).toBe(
      'The error is expected to be an instance of "RangeError". Received "TypeError"\n\nError message:\n\nbad thing',
    );
  });

  it("can be a regular expression for the error as text", () => {
    assert.throws(throwBad, /^TypeError: bad/);
    expect(messageOf(() => assert.throws(throwBad, /good/))).toBe(
      "The input did not match the regular expression /good/. Input:\n\n'TypeError: bad thing'\n",
    );
  });

  it("can be an object with any of its properties", () => {
    assert.throws(throwBad, { name: "TypeError", message: /^bad/, code: /^E\d$/, info: { a: 1 } });
    assert.throws(throwBad, bad);
    const error = thrownBy(() => assert.throws(throwBad, { code: "E2", message: /bad/ }));
    expect(error.message).toBe(
      "Expected values to be strictly deep-equal:\n+ actual - expected\n\n  Comparison {\n+   code: 'E1',\n-   code: 'E2',\n    message: 'bad thing'\n  }\n",
    );
    expect(error).toMatchObject({ actual: bad, operator: "throws", generatedMessage: true });
    expect(messageOf(() => assert.throws(throwBad, { missing: 1 }))).toContain("-   missing: 1");
    expect(messageOf(() => assert.throws(throwBad, {}))).toBe("The argument 'error' may not be an empty object. Received {}");
  });

  it("is missing when nothing is thrown", () => {
    expect(messageOf(() => assert.throws(() => {}))).toBe("Missing expected exception.");
    expect(messageOf(() => assert.throws(() => {}, TypeError, "why"))).toBe("Missing expected exception (TypeError): why");
  });

  it("isn't a text, which is a message", () => {
    expect(messageOf(() => assert.throws(() => {}, "why"))).toBe("Missing expected exception: why");
    expect(thrownBy(() => assert.throws(throwBad, "bad thing"))).toMatchObject({
      code: "ERR_AMBIGUOUS_ARGUMENT",
      message: 'The "error/message" argument is ambiguous. The error message "bad thing" is identical to the message.',
    });
    expect(thrownBy(() => assert.throws(throwBad, 5 as never)).code).toBe("ERR_INVALID_ARG_TYPE");
    expect(thrownBy(() => assert.throws("x" as never)).message).toBe(
      `The "fn" argument must be of type function. Received type string ('x')`,
    );
  });

  it("is the same for rejects()", async () => {
    await assert.rejects(async () => throwBad(), (error: any) => error.code === "E1");
    await assert.rejects(Promise.reject(bad), { code: "E1" });
    const missing: any = await assert.rejects(Promise.resolve()).catch((error) => error);
    expect(missing.message).toBe("Missing expected rejection.");
    const notAPromise: any = await assert.rejects((() => 5) as never).catch((error) => error);
    expect(notAPromise.code).toBe("ERR_INVALID_RETURN_VALUE");
  });
});

describe("what shouldn't be thrown", () => {
  it("is told with its message", async () => {
    expect(messageOf(() => assert.doesNotThrow(throwBad, "why"))).toBe('Got unwanted exception: why\nActual message: "bad thing"');
    expect(messageOf(() => assert.doesNotThrow(throwBad, TypeError))).toBe('Got unwanted exception.\nActual message: "bad thing"');
    const error: any = await assert.doesNotReject(Promise.reject(bad)).catch((error) => error);
    expect(error.message).toBe('Got unwanted rejection.\nActual message: "bad thing"');
  });

  it("is thrown on when it is another error", () => {
    expect(thrownBy(() => assert.doesNotThrow(throwBad, RangeError))).toBe(bad);
    expect(thrownBy(() => assert.doesNotThrow(throwBad, /good/))).toBe(bad);
  });

  it("keeps its stack in ifError()", () => {
    assert.ifError(null);
    const error = thrownBy(() => assert.ifError(bad));
    expect(error.message).toBe("ifError got unwanted exception: bad thing");
    expect(error).toMatchObject({ actual: bad, expected: null, operator: "ifError" });
    expect(messageOf(() => assert.ifError(0))).toBe("ifError got unwanted exception: 0");
  });
});

describe("the message of a failed comparison", () => {
  it("shows two values", () => {
    expect(messageOf(() => assert.strictEqual(1, 2))).toBe("Expected values to be strictly equal:\n\n1 !== 2\n");
    expect(messageOf(() => assert.strictEqual("a long text", "a long word"))).toBe(
      "Expected values to be strictly equal:\n+ actual - expected\n\n+ 'a long text'\n- 'a long word'\n          ^\n",
    );
    expect(messageOf(() => assert.equal(1, 2))).toBe("1 == 2");
    expect(messageOf(() => assert.notStrictEqual(1, 1))).toBe('Expected "actual" to be strictly unequal to: 1');
    expect(messageOf(() => assert.strictEqual([1], [1]))).toBe(
      "Values have same structure but are not reference-equal:\n\n[\n  1\n]\n",
    );
  });

  it("shows which lines differ", () => {
    expect(messageOf(() => assert.deepStrictEqual({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }))).toBe(
      "Expected values to be strictly deep-equal:\n+ actual - expected\n\n  {\n    a: 1,\n    b: [\n      1,\n+     2\n-     3\n    ]\n  }\n",
    );
    const long = Array.from({ length: 20 }, (_, i) => i);
    expect(messageOf(() => assert.deepStrictEqual(long, [...long.slice(0, 19), 99]))).toBe(
      "Expected values to be strictly deep-equal:\n+ actual - expected\n... Skipped lines\n\n  [\n    0,\n    1,\n    2,\n    3,\n...\n    18,\n+   19\n-   99\n  ]\n",
    );
    expect(messageOf(() => assert.deepEqual([1], [2]))).toBe(
      "Expected values to be loosely deep-equal:\n\n[\n  1\n]\n\nshould loosely deep-equal\n\n[\n  2\n]",
    );
    expect(messageOf(() => assert.partialDeepStrictEqual({ a: 1, b: 2 }, { a: 2 }))).toContain("- expected\n\n  {\n+   a: 1,\n+   b: 2\n-   a: 2\n  }");
  });

  it("can be the caller's", () => {
    expect(messageOf(() => assert.strictEqual(1, 2, "why"))).toBe("why\n\n1 !== 2\n");
    expect(messageOf(() => assert.equal(1, 2, "why"))).toBe("why");
    expect(thrownBy(() => assert.equal(1, 2, bad))).toBe(bad);
    expect(thrownBy(() => assert.equal(1, 2, "why")).generatedMessage).toBe(false);
  });

  it("asks for both values", () => {
    expect(thrownBy(() => (assert as any).strictEqual(undefined))).toMatchObject({ name: "TypeError", code: "ERR_MISSING_ARGS" });
  });

  it("is for match() about the text", () => {
    assert.match("abc", /b/);
    assert.doesNotMatch("abc", /x/);
    expect(messageOf(() => assert.match("abc", /x/))).toBe("The input did not match the regular expression /x/. Input:\n\n'abc'\n");
    expect(messageOf(() => assert.doesNotMatch("abc", /b/))).toBe(
      "The input was expected to not match the regular expression /b/. Input:\n\n'abc'\n",
    );
    expect(messageOf(() => assert.match(5 as never, /5/))).toBe(
      'The "string" argument must be of type string. Received type number (5)',
    );
  });
});

describe("the error itself", () => {
  it("has its code in the text", () => {
    const error = thrownBy(() => assert.strictEqual(1, 2, "why"));
    expect(String(error)).toBe("AssertionError [ERR_ASSERTION]: why\n\n1 !== 2\n");
    expect(error.stack).toMatch(/^AssertionError \[ERR_ASSERTION\]: why\n/);
    expect(error).toMatchObject({ name: "AssertionError", code: "ERR_ASSERTION", actual: 1, expected: 2, operator: "strictEqual", diff: "simple" });
    expect(error).toBeInstanceOf(assert.AssertionError);
    expect(error).toBeInstanceOf(Error);
  });

  it("can be made by a program", () => {
    const { AssertionError } = assert;
    expect(new AssertionError({ actual: 1, expected: 2, operator: "strictEqual" }).message).toBe(
      "Expected values to be strictly equal:\n\n1 !== 2\n",
    );
    expect(new AssertionError({ message: "x" }).generatedMessage).toBe(false);
    expect(thrownBy(() => new (AssertionError as any)("x")).code).toBe("ERR_INVALID_ARG_TYPE");
  });

  it("is short when it is shown", () => {
    const error = new assert.AssertionError({ message: "x", actual: "line\n".repeat(20), expected: [[1]] });
    const text = inspect(error);
    expect(text).toContain("expected: [Array],");
    expect(text.split("line").length - 1).toBe(10);
  });

  it("says when there was no value, or nothing to say", () => {
    expect(messageOf(() => (assert as any)())).toBe("No value argument passed to `assert.ok()`");
    expect(messageOf(() => assert.fail())).toBe("Failed");
    expect(messageOf(() => assert.fail("why"))).toBe("why");
    expect(messageOf(() => assert(0, "why"))).toBe("why");
    expect(thrownBy(() => assert.ok(false, bad))).toBe(bad);
  });
});

describe("the module", () => {
  it("is its own ok(), and has a strict one", () => {
    expect(assert.ok).toBe(assert);
    expect(strict.strict).toBe(strict);
    expect(strict.equal).toBe(assert.strictEqual);
    expect(strict.ok).toBe(assert);
  });

  it("makes ones with other options", () => {
    const { Assert } = assert;
    const long = "x".repeat(600);
    const full = new Assert({ diff: "full", strict: false });
    const error = thrownBy(() => full.equal(long, 1));
    expect(error.diff).toBe("full");
    expect(error.message).toBe(`'${long}' == 1`);
    expect(messageOf(() => assert.equal(long, 1))).toBe(`'${"x".repeat(508)}... == 1`);
    const { equal } = full;
    expect(messageOf(() => equal(long, 1))).toBe(`'${"x".repeat(508)}... == 1`);
    expect(thrownBy(() => new Assert({ diff: "x" as never })).message).toBe(
      "The property 'options.diff' must be one of: 'simple', 'full'. Received 'x'",
    );
  });
});

describe("an error of Node's own", () => {
  it("has its code in the text and the stack, but not in the name", () => {
    const error = thrownBy(() => assert.throws("x" as never));
    const text = `TypeError [ERR_INVALID_ARG_TYPE]: The "fn" argument must be of type function. Received type string ('x')`;
    expect(error.name).toBe("TypeError");
    expect(String(error)).toBe(text);
    expect(error.stack.startsWith(`${text}\n    at `)).toBe(true);
    expect(Object.keys(error)).toEqual(["code"]);
  });
});
