import { afterEach, describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { initShellExec, setSpawnChildCallback, shellExec } from "../polyfills/child_process";

// `node` run from the shell passes the options it parsed to the script's process
// as execArgv, whether that runs in this realm or in a child worker.

function run(files: Record<string, string>, line: string): Promise<string> {
  const volume = new MemoryVolume();
  for (const [path, content] of Object.entries(files)) {
    volume.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    volume.writeFileSync(path, content);
  }
  initShellExec(volume, { cwd: "/w" });
  return new Promise((resolve) => shellExec(line, {}, (_error, stdout) => resolve(String(stdout))));
}

afterEach(() => setSpawnChildCallback(null));

describe("node options from the shell", () => {
  it("are in process.execArgv", async () => {
    const show = "console.log(JSON.stringify([process.execArgv, process.argv.slice(2)]));";
    expect(await run({ "/w/show.js": show }, "node --conditions dev show.js --flag")).toBe(
      '[["--conditions","dev"],["--flag"]]\n',
    );
  });

  it("--conditions selects a package's export", async () => {
    const files = {
      "/w/app.js": "console.log(require('pkg'));",
      "/w/node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        exports: { ".": { dev: "./dev.js", default: "./default.js" } },
      }),
      "/w/node_modules/pkg/dev.js": "module.exports = 'dev';",
      "/w/node_modules/pkg/default.js": "module.exports = 'default';",
    };
    expect(await run(files, "node app.js")).toBe("default\n");
    expect(await run(files, "node --conditions dev app.js")).toBe("dev\n");
  });

  it("go to a child worker apart from the script's arguments", async () => {
    const spawns: unknown[] = [];
    setSpawnChildCallback((command, args, options) => {
      spawns.push([command, args.slice(1), options?.execArgv]);
      return Promise.resolve({ pid: 2, exitCode: 0, stdout: "", stderr: "" });
    });
    await run({ "/w/app.js": "" }, "node --conditions dev app.js --flag");
    expect(spawns).toEqual([["node", ["--flag"], ["--conditions", "dev"]]]);
  });
});
