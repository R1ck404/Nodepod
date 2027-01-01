import { expect, test } from "@playwright/test";

// Without SharedArrayBuffer (a page that is not cross-origin isolated) a
// process can't wait for the main thread to hand it the SQLite wasm. It used
// to load the engine at every start for that reason; now it asks for the
// bytes itself, when something opens a database (#173).

type Result = { stdout: string; stderr: string; exitCode: number };
const HARNESS = "/tests/browser/sqlite-without-sab.html";

test("node:sqlite loads only when used, in a page without SharedArrayBuffer", async ({ page, context }) => {
  const sqliteRequests: string[] = [];
  context.on("request", (request) => {
    if (request.url().includes("wa-sqlite")) sqliteRequests.push(request.url());
  });
  await page.route(`**${HARNESS}`, async (route) => {
    const response = await route.fetch();
    const headers = { ...response.headers() };
    delete headers["cross-origin-opener-policy"];
    delete headers["cross-origin-embedder-policy"];
    await route.fulfill({ response, headers });
  });

  await page.goto(HARNESS);
  await expect(page.locator("#status")).toHaveAttribute("data-done", "true", { timeout: 30_000 });
  expect(await page.evaluate(() => typeof SharedArrayBuffer)).toBe("undefined");
  const run = (code: string): Promise<Result> =>
    page.evaluate((source) => (window as unknown as { run(code: string): Promise<Result> }).run(source), code);

  // a program that doesn't use SQLite doesn't load it
  expect(await run("console.log(typeof SharedArrayBuffer)")).toEqual({
    stdout: "undefined\n",
    stderr: "",
    exitCode: 0,
  });
  expect(sqliteRequests).toEqual([]);

  // one that does can open a database right after the require()
  const useSqlite =
    "const { DatabaseSync } = require('node:sqlite');" +
    "const db = new DatabaseSync(':memory:');" +
    "db.exec('CREATE TABLE t (v TEXT)');" +
    "db.prepare('INSERT INTO t VALUES (?)').run('lazy');" +
    "console.log(db.prepare('SELECT v FROM t').get().v);" +
    "db.close()";
  for (let i = 0; i < 2; i++) {
    expect(await run(useSqlite)).toEqual({ stdout: "lazy\n", stderr: "", exitCode: 0 });
  }
  expect(sqliteRequests.length).toBeGreaterThan(0);
});
