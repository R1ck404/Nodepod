// node:test and `node --test`, checked against native Node where the result is deterministic:
// the summary counts, exit codes, the order tests and hooks run in, and which tests a run finds.
// Durations and stack traces differ by nature and are not compared.

import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MemoryVolume } from "../memory-volume";
import { executeNodeBinary, initShellExec, shellExec } from "../polyfills/child_process";
import type { ShellContext } from "../shell/shell-types";

type Files = Record<string, string>;
type Run = { stdout: string; stderr: string; exitCode: number };

const nativeDirs: string[] = [];
afterAll(() => {
  for (const dir of nativeDirs) rmSync(dir, { recursive: true, force: true });
});

function nodepodVolume(files: Files): MemoryVolume {
  const vol = new MemoryVolume();
  for (const [path, content] of Object.entries(files)) {
    const dir = path.substring(0, path.lastIndexOf("/")) || "/";
    if (dir !== "/") vol.mkdirSync(dir, { recursive: true });
    vol.writeFileSync(path, content);
  }
  initShellExec(vol, { cwd: "/" });
  return vol;
}

async function nodepodFile(source: string): Promise<Run> {
  const vol = nodepodVolume({ "/case.test.js": source });
  const ctx: ShellContext = {
    cwd: "/",
    env: { HOME: "/home", PATH: "/usr/bin", PWD: "/" },
    volume: vol,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  };
  return executeNodeBinary("/case.test.js", [], ctx);
}

function nodepodShell(files: Files, command: string): Promise<Run> {
  nodepodVolume(files);
  return new Promise((resolve) =>
    shellExec(command, {}, (err, stdout, stderr) =>
      resolve({ stdout, stderr, exitCode: err ? Number((err as { code?: number }).code ?? 1) : 0 }),
    ),
  );
}

/** Writes `files` (paths under /w) to a temporary folder and runs native Node there. */
function native(files: Files, args: string[]): Run {
  const dir = mkdtempSync(join(tmpdir(), "nodepod-node-test-"));
  nativeDirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path.replace(/^\/w\/?/, ""));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const r = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status ?? 1 };
}

function nativeFile(source: string): Run {
  return native({ "/w/case.test.js": source }, ["--test-reporter=spec", "case.test.js"]);
}

/** The ℹ summary counts, without the duration. */
function summary(stdout: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const m of stdout.matchAll(/^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    counts[m[1]] = (counts[m[1]] ?? 0) + Number(m[2]);
  }
  return counts;
}

/** Lines the test code printed itself (prefixed with LOG), in order. */
const logged = (stdout: string) => stdout.split("\n").filter((l) => l.startsWith("LOG "));

/** Names of the tests reported as passing. */
const passed = (stdout: string) =>
  [...stdout.matchAll(/^\s*✔ (.+?) \([\d.]+ms\)$/gm)].map((m) => m[1]).sort();

const HEADER = "const { test, describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');\n" +
  "const assert = require('node:assert');\n";

const cases: Array<[string, string]> = [
  [
    "queues tests until the module body has finished",
    `let ran = false;
     test('first', () => { ran = true; console.log('LOG in test'); });
     console.log('LOG body end, ran=' + ran);`,
  ],
  [
    "nested suites, hooks, async and callback tests, skip, todo and subtests",
    `const order = [];
     before(() => order.push('before'));
     after(() => console.log('LOG ' + order.join(',')));
     describe('outer', () => {
       beforeEach(() => order.push('beforeEach'));
       afterEach(() => order.push('afterEach'));
       it('first', () => order.push('first'));
       describe('inner', () => {
         it('async', async () => { await new Promise((r) => setTimeout(r, 5)); order.push('async'); });
         it('callback', (t, done) => { setTimeout(() => { order.push('callback'); done(); }, 1); });
       });
       it.skip('skipped', () => order.push('BAD'));
       it.todo('later');
       it('subtests', async (t) => { await t.test('child', () => order.push('child')); });
     });`,
  ],
  [
    "a failing assertion fails the run",
    `describe('math', () => {
       it('adds', () => assert.strictEqual(1 + 1, 2));
       it('breaks', () => assert.strictEqual(1, 2));
     });
     test('after the failure', () => {});`,
  ],
  [
    "a test that times out fails",
    `test('slow', { timeout: 20 }, () => new Promise((r) => setTimeout(r, 1000)));
     test('fast', () => {});`,
  ],
  [
    "an error passed to done fails the test",
    `test('done with error', (t, done) => { setTimeout(() => done(new Error('boom')), 1); });`,
  ],
  [
    "t.skip() and t.todo() inside a test",
    `test('skips itself', (t) => { t.skip('not here'); });
     test('marks itself todo', (t) => { t.todo('soon'); });`,
  ],
  [
    "mock.fn and mock.method",
    `test('mocks', () => {
       const fn = mock.fn((a, b) => a + b);
       assert.strictEqual(fn(2, 3), 5);
       assert.strictEqual(fn.mock.callCount(), 1);
       assert.deepStrictEqual(fn.mock.calls[0].arguments, [2, 3]);
       const obj = { greet: () => 'hi' };
       const m = mock.method(obj, 'greet', () => 'mocked');
       assert.strictEqual(obj.greet(), 'mocked');
       assert.strictEqual(m.mock.callCount(), 1);
       mock.restoreAll();
       assert.strictEqual(obj.greet(), 'hi');
       console.log('LOG mocks ok');
     });`,
  ],
];

describe("node:test matches native Node", () => {
  it.each(cases)("%s", async (_name, body) => {
    const source = HEADER + body;
    const expected = nativeFile(source);
    const actual = await nodepodFile(source);
    expect(actual.exitCode).toBe(expected.exitCode);
    expect(summary(actual.stdout)).toEqual(summary(expected.stdout));
    expect(logged(actual.stdout)).toEqual(logged(expected.stdout));
    expect(passed(actual.stdout)).toEqual(passed(expected.stdout));
  });

  it("is the same callable function through require, default and named imports", async () => {
    const actual = await nodepodFile(
      `const t = require('node:test');
       console.log('LOG ' + [typeof t, t.test === t, typeof t.describe, typeof t.it, typeof t.mock.fn].join(','));`,
    );
    expect(logged(actual.stdout)).toEqual(["LOG function,true,function,function,function"]);
  });

  it("reports failures and sets the exit code", async () => {
    const actual = await nodepodFile(`${HEADER}test('breaks', () => assert.strictEqual(1, 2));`);
    expect(actual.exitCode).toBe(1);
    expect(actual.stdout).toMatch(/^✖ breaks \(/m);
    expect(actual.stdout).toContain("✖ failing tests:");
    expect(actual.stdout).toContain("test at breaks");
  });

  it("starts each script from an empty run when scripts share a realm", async () => {
    const first = await nodepodFile(`${HEADER}test('one', () => {});`);
    const second = await nodepodFile(`${HEADER}test('two', () => { throw new Error('x'); });`);
    expect(summary(first.stdout)).toMatchObject({ tests: 1, pass: 1, fail: 0 });
    expect(first.exitCode).toBe(0);
    expect(summary(second.stdout)).toMatchObject({ tests: 1, pass: 0, fail: 1 });
    expect(second.exitCode).toBe(1);
  });
});

// Node 20 reports the tests that a pattern leaves out as skipped; Node 22, which Nodepod follows,
// leaves them out. So these expect Node 22's results, recorded here, on every version, and on
// Node 22 they also check the recorded results against native Node.
const onNode22 = process.versions.node.startsWith("22.");

describe("--test-name-pattern matches Node 22", () => {
  const source = `${HEADER}
    before(() => console.log('LOG root before'));
    after(() => console.log('LOG root after'));
    beforeEach(() => console.log('LOG root beforeEach'));
    describe('math', () => {
      before(() => console.log('LOG math before'));
      after(() => console.log('LOG math after'));
      it('adds', async (t) => {
        console.log('LOG adds');
        await t.test('child one', () => console.log('LOG child one'));
      });
      it('subtracts', () => console.log('LOG subtracts'));
      it.skip('skipped adds', () => {});
      it.todo('todo adds');
      describe('inner', () => { it('Deep', () => console.log('LOG deep')); });
    });
    describe('strings', () => {
      before(() => console.log('LOG strings before'));
      it('joins', () => console.log('LOG joins'));
      it('fails', () => { throw new Error('x'); });
    });
    describe('empty', () => {});
    describe.skip('skipped suite', () => { it('adds in a skipped suite', () => {}); });
    test('parent', async (t) => { await t.test('child two', () => console.log('LOG child two')); });`;
  const files: Files = { "/w/a.test.js": source };

  /** The exit code, the summary's counts in its order, the LOG lines, and the tests that passed. */
  type Expected = [exitCode: number, counts: string, logged: string, passed: string];
  const result = (run: Run): Expected => {
    const counts = summary(run.stdout);
    return [
      run.exitCode,
      ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo"].map((k) => counts[k]).join(" "),
      logged(run.stdout).map((line) => line.slice(4)).join(", "),
      passed(run.stdout).join(", "),
    ];
  };
  const check = (actual: Run, expected: Expected, nodeFiles: Files, nodeArgs: string[]) => {
    expect(result(actual)).toEqual(expected);
    if (onNode22) expect(result(native(nodeFiles, nodeArgs))).toEqual(expected);
  };

  // Each case is the options' words; they contain no single quotes.
  const options: Array<[string, string[], Expected]> = [
    [
      "a test's name, with its subtests",
      ["--test-name-pattern=adds"],
      [0, "4 1 2 0 0 1 1", "root before, math before, root beforeEach, adds, root beforeEach, child one, root beforeEach, math after, root after", "adds, child one, math"],
    ],
    [
      "the value as a separate word",
      ["--test-name-pattern", "adds"],
      [0, "4 1 2 0 0 1 1", "root before, math before, root beforeEach, adds, root beforeEach, child one, root beforeEach, math after, root after", "adds, child one, math"],
    ],
    [
      "a subtest's name alone",
      ["--test-name-pattern=child"],
      [0, "0 0 0 0 0 0 0", "root before, root after", ""],
    ],
    [
      "a suite's name",
      ["--test-name-pattern=^inner$"],
      [0, "1 2 1 0 0 0 0", "root before, math before, root beforeEach, deep, math after, root after", "Deep, inner, math"],
    ],
    [
      "the names of a test and its suites",
      ["--test-name-pattern=^math inner Deep$"],
      [0, "1 2 1 0 0 0 0", "root before, math before, root beforeEach, deep, math after, root after", "Deep, inner, math"],
    ],
    [
      "case",
      ["--test-name-pattern=deep"],
      [0, "0 0 0 0 0 0 0", "root before, root after", ""],
    ],
    [
      "a /pattern/flags value",
      ["--test-name-pattern=/deep/i"],
      [0, "1 2 1 0 0 0 0", "root before, math before, root beforeEach, deep, math after, root after", "Deep, inner, math"],
    ],
    [
      "several patterns",
      ["--test-name-pattern=joins", "--test-name-pattern", "Deep"],
      [0, "2 3 2 0 0 0 0", "root before, math before, root beforeEach, deep, math after, strings before, root beforeEach, joins, root after", "Deep, inner, joins, math, strings"],
    ],
    [
      "a failing test",
      ["--test-name-pattern=fails"],
      [1, "1 1 0 1 0 0 0", "root before, strings before, root beforeEach, root after", ""],
    ],
    [
      "an empty suite",
      ["--test-name-pattern=empty"],
      [0, "0 1 0 0 0 0 0", "root before, root after", "empty"],
    ],
    [
      "a skipped suite",
      ["--test-name-pattern=skipped suite"],
      [0, "0 1 0 0 0 0 0", "root before, root after", ""],
    ],
    [
      "the root's name",
      ["--test-name-pattern=root"],
      [1, "10 5 7 1 0 1 1", "root before, math before, root beforeEach, adds, root beforeEach, child one, root beforeEach, subtracts, root beforeEach, root beforeEach, deep, math after, strings before, root beforeEach, joins, root beforeEach, root beforeEach, root beforeEach, child two, root after", "Deep, adds, child one, child two, empty, inner, joins, math, parent, subtracts"],
    ],
    [
      "an empty pattern",
      ["--test-name-pattern", ""],
      [1, "10 5 7 1 0 1 1", "root before, math before, root beforeEach, adds, root beforeEach, child one, root beforeEach, subtracts, root beforeEach, root beforeEach, deep, math after, strings before, root beforeEach, joins, root beforeEach, root beforeEach, root beforeEach, child two, root after", "Deep, adds, child one, child two, empty, inner, joins, math, parent, subtracts"],
    ],
    [
      "nothing",
      ["--test-name-pattern=nothing"],
      [0, "0 0 0 0 0 0 0", "root before, root after", ""],
    ],
  ];
  const quoted = (words: string[]) => words.map((w) => `'${w}'`).join(" ");

  it.each(options)("running a file: %s", async (_name, words, expected) => {
    const actual = await nodepodShell(files, `cd /w && node ${quoted(words)} a.test.js`);
    check(actual, expected, files, ["--test-reporter=spec", ...words, "a.test.js"]);
  });

  // A file with no matching test is left out here: Node counts the file itself as a passing test.
  it.each(options.filter(([name]) => !["nothing", "case", "a subtest's name alone"].includes(name)))(
    "node --test: %s",
    async (_name, words, expected) => {
      const actual = await nodepodShell(files, `cd /w && node --test ${quoted(words)} a.test.js`);
      check(actual, expected, files, ["--test", "--test-reporter=spec", ...words, "a.test.js"]);
    },
  );

  it("is read before --test, and filters every file", async () => {
    const two = { ...files, "/w/b.test.js": `${HEADER}test('joins too', () => {}); test('other', () => {});` };
    const actual = await nodepodShell(two, "cd /w && node --test-name-pattern joins --test");
    const log = "root before, strings before, root beforeEach, joins, root after";
    check(actual, [0, "2 1 2 0 0 0 0", log, "joins, joins too, strings"], two, [
      "--test-name-pattern", "joins", "--test", "--test-reporter=spec",
    ]);
  });

  it("does not carry over to the next run", async () => {
    await nodepodShell(files, "cd /w && node --test-name-pattern=joins a.test.js");
    const actual = await nodepodShell(files, "cd /w && node a.test.js");
    const expected = native(files, ["--test-reporter=spec", "a.test.js"]);
    expect(result(actual)).toEqual(result(expected));
  });

  it.each([[["--test"]], [[]]])("is not read after the file (node %j)", async (mode) => {
    const one = { "/w/a.test.js": `${HEADER}test('a', () => {});` };
    const actual = await nodepodShell(one, `cd /w && node ${mode.join(" ")} a.test.js --test-name-pattern=nothing`);
    check(actual, [0, "1 0 1 0 0 0 0", "", "a"], one, [
      ...mode, "--test-reporter=spec", "a.test.js", "--test-name-pattern=nothing",
    ]);
  });

  it("is in process.execArgv, as written", async () => {
    const show = { "/w/show.js": "console.log('LOG ' + JSON.stringify([process.execArgv, process.argv.slice(2)]));" };
    const words = ["--test-name-pattern", "a b", "--test-name-pattern=c", "show.js", "--flag"];
    const actual = await nodepodShell(show, `cd /w && node ${quoted(words)}`);
    expect(logged(actual.stdout)).toEqual(logged(native(show, words).stdout));
  });

  // Counts are not compared: Node also cancels the tests a broken suite had already declared.
  it.each(["", "async "])("reports a suite whose %sbody fails, though nothing in it matches", async (kind) => {
    const broken = {
      "/w/a.test.js": `${HEADER}describe('outer', () => {
        describe('broken', ${kind}() => { it('child', () => {}); throw new Error('collect'); });
      });
      test('ok', () => {});
      test('other', () => {});`,
    };
    const expected = native(broken, ["--test-reporter=spec", "--test-name-pattern=ok", "a.test.js"]);
    const actual = await nodepodShell(broken, "cd /w && node --test-name-pattern=ok a.test.js");
    for (const run of [actual, expected]) {
      expect(run.exitCode).toBe(1);
      expect(run.stdout).toMatch(/✖ broken/);
      expect(passed(run.stdout)).toEqual(["ok"]);
    }
  });

  it.each(["(", "/(/", "/ok/zz"])("rejects the invalid pattern %s", async (pattern) => {
    // the middle of the message is V8's own
    const start = "The argument '--test-name-pattern' is an invalid regular expression. Invalid ";
    for (const mode of [[], ["--test"]]) {
      const actual = await nodepodShell(files, `cd /w && node ${mode.join(" ")} '--test-name-pattern=${pattern}' a.test.js`);
      const runs = [actual];
      if (onNode22) runs.push(native(files, [...mode, `--test-name-pattern=${pattern}`, "a.test.js"]));
      for (const run of runs) {
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toContain(start);
        expect(run.stderr).toContain(`. Received '${pattern}'`);
        expect(passed(run.stdout)).toEqual([]);
      }
    }
  });

  it.each([
    [["--test-name-pattern"]],
    [["--test-name-pattern="]],
    [["--test-name-pattern", "--test-only"]],
  ])("requires a value: %j", async (words) => {
    for (const mode of [[], ["--test"]]) {
      const expected = native(files, [...mode, ...words]);
      const actual = await nodepodShell(files, `cd /w && node ${[...mode, ...words].join(" ")}`);
      expect(actual.exitCode).toBe(9);
      expect(actual.exitCode).toBe(expected.exitCode);
      expect(expected.stderr.trim().endsWith(actual.stderr.trim().replace(/^node: /, ""))).toBe(true);
    }
  });
});

describe("node --test", () => {
  const pass = (name: string) => `const test = require('node:test'); test('${name}', () => {});\n`;
  const fail = (name: string) => `const test = require('node:test'); test('${name}', () => { throw new Error('x'); });\n`;

  const tree: Files = {
    "/w/a.test.js": pass("a.test.js"),
    "/w/test-b.js": pass("test-b.js"),
    "/w/c_test.mjs": "import test from 'node:test';\ntest('c_test.mjs', () => {});\n",
    "/w/d-test.cjs": pass("d-test.cjs"),
    "/w/test.js": pass("test.js"),
    "/w/test/e.js": pass("test/e.js"),
    "/w/test/sub/f.cjs": pass("test/sub/f.cjs"),
    "/w/lib/helper.js": fail("lib/helper.js is not a test file"),
    "/w/node_modules/pkg/x.test.js": fail("node_modules is skipped"),
  };

  it("finds the same files as native Node", async () => {
    const expected = native(tree, ["--test", "--test-reporter=spec"]);
    const actual = await nodepodShell(tree, "cd /w && node --test");
    expect(actual.exitCode).toBe(0);
    expect(actual.exitCode).toBe(expected.exitCode);
    expect(passed(actual.stdout)).toEqual(passed(expected.stdout));
  });

  it("runs only the files given", async () => {
    const expected = native(tree, ["--test", "--test-reporter=spec", "a.test.js", "lib/helper.js"]);
    const actual = await nodepodShell(tree, "cd /w && node --test a.test.js lib/helper.js");
    expect(actual.exitCode).toBe(expected.exitCode);
    expect(passed(actual.stdout)).toEqual(passed(expected.stdout));
    expect(passed(actual.stdout)).toEqual(["a.test.js"]);
  });

  // Node 20 searches a folder given on the command line; Node 22 reads arguments as glob patterns.
  it("searches a folder given on the command line", async () => {
    const actual = await nodepodShell(tree, "cd /w && node --test test");
    expect(actual.exitCode).toBe(0);
    expect(passed(actual.stdout)).toEqual(["test/e.js", "test/sub/f.cjs"]);
  });

  it("exits 1 when any file fails, and still runs the others", async () => {
    const files = { "/w/ok.test.js": pass("ok"), "/w/bad.test.js": fail("bad") };
    const expected = native(files, ["--test", "--test-reporter=spec"]);
    const actual = await nodepodShell(files, "cd /w && node --test");
    expect(actual.exitCode).toBe(1);
    expect(actual.exitCode).toBe(expected.exitCode);
    expect(passed(actual.stdout)).toEqual(["ok"]);
    expect(actual.stdout).toMatch(/✖ bad/);
  });

  it("accepts --test-* options", async () => {
    const actual = await nodepodShell(
      { "/w/a.test.js": pass("a") },
      "cd /w && node --test --test-reporter spec --test-concurrency=1 a.test.js",
    );
    expect(actual.exitCode).toBe(0);
    expect(passed(actual.stdout)).toEqual(["a"]);
  });

  // A switch takes no value, so the file after it still runs.
  it("runs the file after --test-force-exit, as Node does", async () => {
    const files = { "/w/a.test.js": pass("a"), "/w/other.test.js": pass("other") };
    const expected = native(files, ["--test", "--test-reporter=spec", "--test-force-exit", "a.test.js"]);
    const actual = await nodepodShell(files, "cd /w && node --test --test-force-exit a.test.js");
    expect(actual.exitCode).toBe(expected.exitCode);
    expect(passed(actual.stdout)).toEqual(passed(expected.stdout));
    expect(passed(actual.stdout)).toEqual(["a"]);
  });

  // Not compared with native Node: Nodepod accepts --test-only without filtering by `only`, and
  // Node 20 has no --test-update-snapshots (added in 22.3). These check only which file runs.
  it.each(["--test-only", "--test-update-snapshots"])("runs the file after %s", async (flag) => {
    const files = { "/w/a.test.js": pass("a"), "/w/other.test.js": pass("other") };
    const actual = await nodepodShell(files, `cd /w && node --test ${flag} a.test.js`);
    expect(actual.exitCode).toBe(0);
    expect(passed(actual.stdout)).toEqual(["a"]);
  });

  it("skips the value of an option given as a separate word", async () => {
    const files = { "/w/a.test.js": pass("a"), "/w/other.test.js": pass("other") };
    const actual = await nodepodShell(
      files,
      "cd /w && node --test --test-name-pattern a --test-timeout 5000 --test-shard 1/1 a.test.js",
    );
    expect(actual.exitCode).toBe(0);
    expect(passed(actual.stdout)).toEqual(["a"]);
  });

  it("fails for a path that does not exist", async () => {
    const actual = await nodepodShell({ "/w/a.test.js": pass("a") }, "cd /w && node --test missing.test.js");
    expect(actual.exitCode).toBe(1);
    expect(actual.stderr).toContain("Could not find '/w/missing.test.js'");
  });
});
