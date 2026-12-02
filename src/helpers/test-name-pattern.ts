// `--test-name-pattern`, shared by `node` (which checks the patterns before `node --test` runs
// any file) and node:test (which reads them from process.execArgv, as Node passes them on).

export const NAME_PATTERN_OPTION = "--test-name-pattern";

/** `/source/flags` or a plain regular expression source, as Node reads it. */
function toRegExp(value: string): RegExp {
  const literal = /^\/(.*)\/([a-z]*)$/.exec(value);
  try {
    return new RegExp(literal?.[1] || value, literal?.[2] || "");
  } catch (err) {
    const error = new TypeError(
      `The argument '${NAME_PATTERN_OPTION}' is an invalid regular expression. ` +
        `${(err as Error).message}. Received '${value}'`,
    );
    throw Object.assign(error, { code: "ERR_INVALID_ARG_VALUE" });
  }
}

/** The patterns in a process's `execArgv`, written `--name value` or `--name=value`. */
export function parseNamePatterns(execArgv: readonly string[]): RegExp[] {
  const patterns: RegExp[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === NAME_PATTERN_OPTION) patterns.push(toRegExp(execArgv[++i] ?? ""));
    else if (arg.startsWith(`${NAME_PATTERN_OPTION}=`)) {
      patterns.push(toRegExp(arg.slice(NAME_PATTERN_OPTION.length + 1)));
    }
  }
  return patterns;
}
