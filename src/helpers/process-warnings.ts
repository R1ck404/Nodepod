// process.emitWarning(), and the listener that prints warnings on stderr.
// Node has that as an ordinary listener of the 'warning' event, so a program
// can take it away with process.removeAllListeners("warning").

export interface WarningOptions {
  type?: string;
  code?: string;
  detail?: string;
  ctor?: Function;
}

export type Warning = Error & { code?: unknown; detail?: unknown };

interface WarningProcess {
  pid: number;
  env: Record<string, string | undefined>;
  execArgv: string[];
  stderr: { write: (text: string) => unknown };
  emit: (event: string, ...args: unknown[]) => unknown;
  nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => void;
  noDeprecation?: boolean;
  throwDeprecation?: boolean;
  traceDeprecation?: boolean;
  traceProcessWarnings?: boolean;
}

function received(value: unknown): string {
  if (value == null) return String(value);
  if (typeof value === "function") return `function ${value.name}`;
  if (typeof value === "object") return `an instance of ${value.constructor?.name ?? "Object"}`;
  return `type ${typeof value} (${String(value)})`;
}

function invalidArgument(name: string, expected: string, value: unknown): TypeError {
  return Object.assign(
    new TypeError(`The "${name}" argument must be of type string${expected}. Received ${received(value)}`),
    { code: "ERR_INVALID_ARG_TYPE" },
  );
}

/** Options given to `node`, or through NODE_OPTIONS. */
function nodeOptions(proc: WarningProcess): string[] {
  const fromEnv = proc.env.NODE_OPTIONS;
  return fromEnv ? [...proc.execArgv, ...fromEnv.split(/\s+/)] : proc.execArgv;
}

function isDisabled(warning: Warning, options: string[]): boolean {
  return options.some((option, i) => {
    const value = option === "--disable-warning" ? options[i + 1] : /^--disable-warning=(.*)/.exec(option)?.[1];
    return value !== undefined && (value === warning.code || value === warning.name);
  });
}

export function createWarnings(proc: WarningProcess): {
  emitWarning: (
    warning: string | Error,
    type?: string | WarningOptions | Function,
    code?: string | Function,
    ctor?: Function,
  ) => void;
  printWarning: (warning: unknown) => void;
} {
  let toldHowToTrace = false;

  function emitWarning(
    warning: string | Error,
    type?: string | WarningOptions | Function,
    code?: string | Function,
    ctor?: Function,
  ): void {
    let detail: string | undefined;
    if (type !== null && typeof type === "object" && !Array.isArray(type)) {
      ({ code, ctor } = type);
      if (typeof type.detail === "string") detail = type.detail;
      type = type.type || "Warning";
    } else if (typeof type === "function") {
      ctor = type;
      code = type = undefined;
    }
    if (type !== undefined && typeof type !== "string") throw invalidArgument("type", "", type);
    if (typeof code === "function") {
      ctor = code;
      code = undefined;
    } else if (code !== undefined && typeof code !== "string") {
      throw invalidArgument("code", "", code);
    }

    let error: Warning;
    if (typeof warning === "string") {
      error = new Error(warning);
      error.name = type || "Warning";
      if (code !== undefined) error.code = code;
      if (detail !== undefined) error.detail = detail;
      // the stack starts where the warning was given
      (Error as any).captureStackTrace?.(error, ctor ?? emitWarning);
    } else if (warning instanceof Error) {
      error = warning;
    } else {
      throw invalidArgument("warning", " or an instance of Error", warning);
    }

    if (error.name === "DeprecationWarning") {
      const options = nodeOptions(proc);
      if (proc.noDeprecation || options.includes("--no-deprecation")) return;
      if (proc.throwDeprecation || options.includes("--throw-deprecation")) {
        proc.nextTick(() => {
          throw error;
        });
        return;
      }
    }
    // (looked up then: programs replace process.emit to filter warnings)
    proc.nextTick(() => proc.emit("warning", error));
  }

  function printWarning(value: unknown): void {
    if (!(value instanceof Error)) return;
    const warning = value as Warning;
    const options = nodeOptions(proc);
    if (proc.env.NODE_NO_WARNINGS === "1" || options.includes("--no-warnings") || isDisabled(warning, options)) return;
    const isDeprecation = warning.name === "DeprecationWarning";
    if (isDeprecation && proc.noDeprecation) return;

    const trace =
      proc.traceProcessWarnings ||
      options.includes("--trace-warnings") ||
      (isDeprecation && (proc.traceDeprecation || options.includes("--trace-deprecation")));
    let text = `(node:${proc.pid}) `;
    if (warning.code) text += `[${warning.code}] `;
    text += trace && warning.stack ? warning.stack : String(warning);
    if (typeof warning.detail === "string") text += `\n${warning.detail}`;
    if (!trace && !toldHowToTrace) {
      toldHowToTrace = true;
      const option = isDeprecation ? "--trace-deprecation" : "--trace-warnings";
      text += `\n(Use \`node ${option} ...\` to show where the warning was created)`;
    }
    proc.stderr.write(text + "\n");
  }

  return { emitWarning, printWarning };
}
