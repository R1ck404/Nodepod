// What a program's name stands for, and which programs read their input.

import { DEFAULT_ENV, MOCK_PROCESS } from "../constants/config.js";
import type { MemoryVolume } from "../memory-volume.js";
import { BASH_BUILTIN_HELP } from "./bash-help.js";
import { builtins } from "./shell-builtins.js";
import { resolvePath } from "./shell-helpers.js";
import { canonicalVirtualCommandName } from "./shell-stream-commands.js";

/** What starting a program runs: node with its arguments, node with a file, or something for the shell. */
export type Program =
  | { kind: "node" }
  | { kind: "script"; path: string }
  /** Maybe another `file` than was asked for, with `args` before its own. */
  | { kind: "shell"; file: string; args: string[] };

/** The name of the system's error if it can't be started. */
export type ProgramError = "ENOENT" | "EACCES" | "ENOEXEC";

// bash has these itself, and no system has them as files
const SHELL_ONLY = new Set(Object.keys(BASH_BUILTIN_HELP));
for (const name of ["[", "echo", "false", "kill", "printf", "pwd", "test", "true"]) SHELL_ONLY.delete(name);

const standIn = (name: string) => `# ${name}, built into nodepod\n`;
const STAND_IN = /^# (\S+), built into nodepod\n$/;

/** Files that stand for what is built in, for those who look it up in PATH (`which bash`, zx). */
export const PROGRAM_FILES: Record<string, string> = {
  "/bin/sh": standIn("sh"),
  "/bin/bash": standIn("bash"),
  [MOCK_PROCESS.EXEC_PATH]: standIn("node"),
  "/usr/local/bin/npm": standIn("npm"),
  "/usr/local/bin/npx": standIn("npx"),
  // `node $npm_execpath run build`, as npm-run-all does
  [DEFAULT_ENV.npm_execpath]: `#!/usr/bin/env node
const npm = require("child_process").spawn("npm", process.argv.slice(2), { stdio: "inherit" });
npm.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code)));
`,
};

const SHELLS = new Set(["sh", "bash"]);
const DEFAULT_PATH = "/bin:/usr/bin";
const HEAD = 64 * 1024;

const decoder = new TextDecoder();

/** Looks as execvp() does: in the directories of PATH, unless the name is a path itself. */
export function findProgram(
  volume: MemoryVolume,
  commands: { has(name: string): boolean },
  file: string,
  cwd: string,
  path: string | undefined,
): Program | ProgramError {
  const name = canonicalVirtualCommandName(file);
  if (!name.includes("/")) {
    if (name === "node") return { kind: "node" };
    if (SHELLS.has(name) || commands.has(name) || (builtins.has(name) && !SHELL_ONLY.has(name))) {
      return { kind: "shell", file, args: [] };
    }
  }
  const candidates = file.includes("/")
    ? [resolvePath(file, cwd)]
    : (path ?? DEFAULT_PATH).split(":").map((dir) => resolvePath(`${dir || "."}/${file}`, cwd));
  let error: ProgramError = "ENOENT";
  for (const candidate of candidates) {
    const kind = volume.kindSync(candidate);
    if (kind === "directory") error = "EACCES";
    if (kind !== "file") continue;
    const program = describeFile(volume, candidate);
    if (program !== "ENOENT") return program;
  }
  return error;
}

/** What running a file comes down to. */
export function describeFile(volume: MemoryVolume, path: string): Program | ProgramError {
  let bytes: Uint8Array;
  try {
    bytes = volume.readFileSync(path).subarray(0, HEAD);
  } catch {
    return "EACCES";
  }
  if (isNative(bytes)) return "ENOEXEC";
  const text = decoder.decode(bytes);
  // (a link to it, or a copy)
  const builtIn = STAND_IN.exec(text)?.[1];
  if (builtIn) return builtIn === "node" ? { kind: "node" } : { kind: "shell", file: builtIn, args: [] };
  // what installing a package puts in .bin: node "/node_modules/pkg/index.js" "$@"
  const target = /node\s+"([^"]+)"/.exec(text)?.[1];
  if (target && volume.existsSync(target)) return { kind: "script", path: target };
  const interpreter = /^#!\s*(\S+)(?:[ \t]+(?:-S[ \t]+)?(\S+))?/.exec(text);
  if (interpreter) {
    const [, program, first] = interpreter;
    const name = (/\/env$/.test(program) && first ? first : program).split("/").pop()!;
    if (/^(?:ba|da|a|z|k)?sh$/.test(name)) return { kind: "shell", file: "sh", args: [path] };
    if (/^(?:python|perl|ruby|php|lua|awk|tclsh|Rscript)/.test(name)) return "ENOENT";
    return { kind: "script", path };
  }
  if (/\.(?:[cm]?[jt]sx?)$/.test(path) || /^(?:['"]use strict['"]|var |let |const |import |module\.)/.test(text)) {
    return { kind: "script", path };
  }
  return { kind: "shell", file: "sh", args: [path] };
}

/** A program for the processor: ELF, Mach-O or Windows. */
function isNative([a, b, c, d]: Uint8Array): boolean {
  const magic = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  return (
    magic === 0x7f454c46 ||
    magic === 0xcffaedfe ||
    magic === 0xcefaedfe ||
    magic === 0xcafebabe ||
    (a === 0x4d && b === 0x5a && c < 0x20)
  );
}

interface InputRule {
  /** How many operands come before the files. */
  before?: number;
  /** Options that take the next word, and those that take the place of what comes before the files. */
  valued?: string[];
  instead?: string[];
  /** Options with which it doesn't read its input. */
  never?: string[];
}

// Programs that read their input if they get no file.
const READS_WITHOUT_FILE: Record<string, InputRule> = {
  base64: { valued: ["-w", "--wrap"] },
  cat: {},
  cut: { valued: ["-b", "-c", "-d", "-f", "--bytes", "--characters", "--delimiter", "--fields"] },
  egrep: { before: 1, valued: ["-A", "-B", "-C", "-m"], instead: ["-e", "-f"], never: ["-r", "-R", "--recursive"] },
  fgrep: { before: 1, valued: ["-A", "-B", "-C", "-m"], instead: ["-e", "-f"], never: ["-r", "-R", "--recursive"] },
  fold: { valued: ["-w", "--width"] },
  grep: { before: 1, valued: ["-A", "-B", "-C", "-m"], instead: ["-e", "-f"], never: ["-r", "-R", "--recursive"] },
  head: { valued: ["-n", "-c", "--lines", "--bytes"] },
  od: { valued: ["-A", "-j", "-N", "-t", "-w"] },
  rev: {},
  sed: { before: 1, valued: ["-l"], instead: ["-e", "-f", "--expression", "--file"] },
  sort: { valued: ["-k", "-t", "-o", "-S", "-T", "--key", "--field-separator", "--output"] },
  tail: { valued: ["-n", "-c", "--lines", "--bytes"] },
  uniq: { valued: ["-f", "-s", "-w"] },
  wc: {},
};
const ALWAYS_READS = new Set(["mapfile", "read", "readarray", "select", "tee", "tr", "xargs"]);

/** Whether a command reads its input, as far as its arguments tell. */
export function readsInput([command, ...args]: string[]): boolean {
  const name = canonicalVirtualCommandName(command);
  if (ALWAYS_READS.has(name) || args.includes("-") || args.includes("/dev/stdin")) return true;
  const rule = READS_WITHOUT_FILE[name];
  if (!rule) return false;
  let operands = -(rule.before ?? 0);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "--version") return false;
    if (arg === "--") {
      operands += args.length - i - 1;
      break;
    }
    if (!arg.startsWith("-")) {
      operands++;
      continue;
    }
    // (short options can be in one word: -rn)
    const has = (options?: string[]) =>
      !!options?.some((option) => option === arg || (option.length === 2 && /^-[a-zA-Z]+$/.test(arg) && arg.includes(option[1])));
    if (has(rule.never)) return false;
    if (has(rule.instead)) {
      if (operands < 0) operands++;
      if (rule.instead!.some((option) => arg.endsWith(option.slice(1)) && !arg.includes("="))) i++;
    } else if (rule.valued?.includes(arg)) {
      i++;
    }
  }
  return operands <= 0;
}
