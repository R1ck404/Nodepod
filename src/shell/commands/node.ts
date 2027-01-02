import type { ShellCommand } from "../shell-types.js";
import type { PmDeps } from "./pm-types.js";
import { VERSIONS } from "../../constants/config.js";
import { parseNamePatterns } from "../../helpers/test-name-pattern.js";
import { parseAst } from "../../polyfills/rollup.js";
import { isTypeScriptFile, stripTypeScript } from "../../strip-typescript.js";
import { resolvePath } from "../shell-helpers.js";
import { parseNodeArguments } from "./node-arguments.js";

const A_RESET = "\x1b[0m";
const A_BOLD = "\x1b[1m";
const USAGE = `${A_BOLD}Usage:${A_RESET} node`;

export function createNodeCommand(deps: PmDeps): ShellCommand {
  return {
    name: "node",
    async execute(params, ctx) {
      if (!deps.hasFile("/"))
        return { stdout: "", stderr: "Volume unavailable\n", exitCode: 1 };

      const parsed = parseNodeArguments(params);
      const { args: scriptArgs, execArgv } = parsed;
      if (parsed.incomplete) return missingArgument(parsed.incomplete);
      if (parsed.mode === "version") return { stdout: VERSIONS.NODE + "\n", stderr: "", exitCode: 0 };
      if (parsed.mode === "help") return { stdout: `${USAGE} [options] [script.js] [arguments]\n`, stderr: "", exitCode: 0 };
      if (parsed.mode === "test") {
        try {
          parseNamePatterns(execArgv);
        } catch (err) {
          const { name, code, message } = err as Error & { code?: string };
          return { stdout: "", stderr: `${name} [${code}]: ${message}\n`, exitCode: 1 };
        }
        return runTestFiles(deps, ctx, parsed.testFiles, execArgv);
      }
      const { file: target, prints } = parsed;
      if (parsed.code !== undefined) return deps.runCode(parsed.code, scriptArgs, ctx, { execArgv, prints });
      if (!target && !execArgv.includes("-i") && !execArgv.includes("--interactive")) {
        // its input is the program
        const code = ctx.stdin ?? (await ctx.input?.readAll(ctx.signal));
        if (code !== undefined) return deps.runCode(code, scriptArgs, { ...ctx, stdin: "" }, { execArgv, prints });
      }

      if (!target)
        return {
          stdout: "",
          stderr: `${USAGE} <file> [args...]\n`,
          exitCode: 1,
        };

      if (parsed.mode === "check") {
        const fullPath = resolvePath(target, ctx.cwd);
        let source: string;
        try {
          source = ctx.volume.readFileSync(fullPath, "utf8");
        } catch {
          return {
            stdout: "",
            stderr: `node: ${target}: No such file or directory\n`,
            exitCode: 1,
          };
        }
        const sourceLimit = ctx.limits?.maxExpansionBytes ?? 1024 * 1024;
        if (source.length > sourceLimit) {
          return {
            stdout: "",
            stderr: `node: source exceeds ${sourceLimit} characters\n`,
            exitCode: 1,
          };
        }
        if (isTypeScriptFile(fullPath)) {
          source = stripTypeScript(source, fullPath);
        }
        try {
          parseAst(source, undefined, fullPath);
          return { stdout: "", stderr: "", exitCode: 0 };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            stdout: "",
            stderr: `${fullPath}\n${msg}\n`,
            exitCode: 1,
          };
        }
      }

      return deps.executeNodeBinary(target, scriptArgs, ctx, { execArgv });
    },
  };
}

function missingArgument(option: string): { stdout: string; stderr: string; exitCode: number } {
  return { stdout: "", stderr: `node: ${option} requires an argument\n`, exitCode: 9 };
}

/** Node's default test-file patterns: test.js, test-*.js, *.test.js, *-test.js, *_test.js and test/ folders. */
const TEST_FILE = /(^|\/)(test|test-.+|.+[.\-_]test)\.(c|m)?js$/;
const SCRIPT_FILE = /\.(c|m)?js$/;

function findTestFiles(ctx: Parameters<ShellCommand["execute"]>[1], dir: string, inTestDir: boolean, found: string[]): void {
  let names: string[];
  try {
    names = ctx.volume.readdirSync(dir) as string[];
  } catch {
    return;
  }
  for (const name of [...names].sort()) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = dir === "/" ? `/${name}` : `${dir}/${name}`;
    let isDir = false;
    try {
      isDir = ctx.volume.statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) findTestFiles(ctx, full, inTestDir || name === "test", found);
    else if (TEST_FILE.test(full) || (inTestDir && SCRIPT_FILE.test(name))) found.push(full);
  }
}

/** `node --test [files]`: runs each test file in turn and fails if any of them fails. */
async function runTestFiles(
  deps: PmDeps,
  ctx: Parameters<ShellCommand["execute"]>[1],
  files: string[],
  execArgv: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const targets: string[] = [];
  if (files.length) {
    for (const f of files) {
      const full = resolvePath(f, ctx.cwd);
      let isDir = false;
      try {
        isDir = ctx.volume.statSync(full).isDirectory();
      } catch {
        return { stdout: "", stderr: `Could not find '${full}'\n`, exitCode: 1 };
      }
      // Every script under a test/ folder is a test file, including when that folder is the one given.
      if (isDir) findTestFiles(ctx, full, full.split("/").includes("test"), targets);
      else targets.push(full);
    }
  } else {
    findTestFiles(ctx, ctx.cwd, false, targets);
  }
  if (!targets.length) {
    return { stdout: "ℹ tests 0\nℹ pass 0\nℹ fail 0\n", stderr: "", exitCode: 0 };
  }
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  for (const file of targets) {
    const result = await deps.executeNodeBinary(file, [], ctx, { execArgv });
    stdout += result.stdout;
    stderr += result.stderr;
    if (result.exitCode !== 0) exitCode = 1;
  }
  return { stdout, stderr, exitCode };
}

export function createNpxCommand(deps: PmDeps): ShellCommand {
  return {
    name: "npx",
    async execute(params, ctx) {
      return deps.npxExecute(params, ctx);
    },
  };
}
