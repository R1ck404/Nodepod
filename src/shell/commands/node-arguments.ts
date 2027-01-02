// The command line of node: its own options, then a file and what that gets.

import { NAME_PATTERN_OPTION } from "../../helpers/test-name-pattern.js";

export interface NodeArguments {
  /** What it runs, and the arguments of that. */
  file?: string;
  args: string[];
  /** The options that the program can see in process.execArgv. */
  execArgv: string[];
  /** Runs this instead of a file, and prints what it gives. */
  code?: string;
  prints: boolean;
  /** Something else than running a program. */
  mode?: "check" | "test" | "version" | "help";
  testFiles: string[];
  /** An option without the value that it needs. */
  incomplete?: string;
}

/** The `--test-*` options that take a value (`--name value` or `--name=value`), as in Node 22. */
const TEST_VALUE_OPTIONS = new Set([
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
]);

// what they load or change is built in here, or can't be used
const DROPPED_VALUE_OPTIONS = new Set([
  "-r",
  "--require",
  "--experimental-specifier-resolution",
  "--loader",
  "--experimental-loader",
  "--import",
]);
const VALUE_OPTIONS = new Set(["--conditions", "-C", "--disable-warning"]);

export function parseNodeArguments(params: string[]): NodeArguments {
  const parsed: NodeArguments = { args: [], execArgv: [], prints: false, testFiles: [] };
  const { execArgv, testFiles } = parsed;
  let isTest = false;
  let i = 0;
  for (; i < params.length; i++) {
    const param = params[i];
    const code = /^(-e|--eval|-p|--print|-pe)(?:=([^]*))?$/.exec(param);
    if (code) {
      if (code[1] !== "-e" && code[1] !== "--eval") parsed.prints = true;
      // (`-p -e code` is one thing too)
      const value = code[2] ?? params[i + 1];
      if (value === undefined || (code[2] === undefined && /^(-e|--eval)$/.test(value))) continue;
      parsed.code = value;
      if (code[2] === undefined) i++;
    } else if (param === "--test") {
      isTest = true;
    } else if (
      // Node reads no options after the first file, so a pattern there filters nothing.
      testFiles.length === 0 &&
      (param === NAME_PATTERN_OPTION || param.startsWith(`${NAME_PATTERN_OPTION}=`))
    ) {
      execArgv.push(param);
      if (param === NAME_PATTERN_OPTION) {
        const value = params[++i];
        if (value === undefined || value.startsWith("-")) return { ...parsed, incomplete: param };
        execArgv.push(value);
      } else if (param === `${NAME_PATTERN_OPTION}=`) {
        return { ...parsed, incomplete: param };
      }
    } else if (isTest && param.startsWith("--test-")) {
      // The other --test-* options are accepted and ignored. Only those that take a value skip the
      // next word; switches such as --test-only leave it, so a file after them still runs.
      if (TEST_VALUE_OPTIONS.has(param) && i + 1 < params.length) i++;
    } else if (isTest && !param.startsWith("-")) {
      testFiles.push(param);
    } else if (param === "--check" || param === "-c") {
      parsed.mode = "check";
    } else if (param === "--version" || param === "-v") {
      return { ...parsed, mode: "version" };
    } else if (param === "--help" || param === "-h") {
      return { ...parsed, mode: "help" };
    } else if (VALUE_OPTIONS.has(param)) {
      execArgv.push(param, params[++i] ?? "");
    } else if (DROPPED_VALUE_OPTIONS.has(param)) {
      i++;
    } else if (param === "--") {
      i++;
      break;
    } else if (param.startsWith("-") && param !== "-") {
      // unknown flags (--harmony, --inspect, etc.) do nothing
      execArgv.push(param);
    } else {
      break;
    }
  }
  if (isTest) parsed.mode = "test";
  if (parsed.code === undefined && !isTest && i < params.length) {
    const file = params[i++];
    // (- is its input)
    if (file !== "-") parsed.file = file;
  }
  parsed.args = params.slice(i);
  return parsed;
}
