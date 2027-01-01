// util.getCallSites: the calls that led here, newest first.

interface Site {
  getFunctionName(): string | null;
  getFileName(): string | null | undefined;
  getScriptNameOrSourceURL?(): string | null | undefined;
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
}

export interface CallSite {
  functionName: string;
  scriptId: string;
  scriptName: string;
  lineNumber: number;
  columnNumber: number;
  column: number;
}

const scriptIds = new Map<string, string>();

function scriptIdOf(name: string): string {
  let id = scriptIds.get(name);
  if (id === undefined) scriptIds.set(name, (id = String(scriptIds.size + 1)));
  return id;
}

/** The `count` calls above `callee`. None where the browser can't tell. */
export function callSitesAbove(callee: Function, count: number): CallSite[] {
  const ErrorClass = Error as unknown as {
    captureStackTrace?(target: object, above: Function): void;
    prepareStackTrace?: unknown;
    stackTraceLimit?: number;
  };
  if (!ErrorClass.captureStackTrace) return [];
  const { prepareStackTrace, stackTraceLimit } = ErrorClass;
  let sites: unknown;
  try {
    ErrorClass.prepareStackTrace = (_error: Error, found: Site[]) => found;
    ErrorClass.stackTraceLimit = count;
    const holder: { stack?: unknown } = {};
    ErrorClass.captureStackTrace(holder, callee);
    sites = holder.stack;
  } finally {
    ErrorClass.prepareStackTrace = prepareStackTrace;
    ErrorClass.stackTraceLimit = stackTraceLimit;
  }
  if (!Array.isArray(sites)) return [];
  return (sites as Site[]).slice(0, count).map((site) => {
    const scriptName = site.getFileName() ?? site.getScriptNameOrSourceURL?.() ?? "";
    // a module runs in an eval here, which Node has no function for
    const name = site.getFunctionName() ?? "";
    const column = site.getColumnNumber() ?? 0;
    return Object.assign(Object.create(null), {
      functionName: name === "eval" ? "" : name,
      scriptId: scriptIdOf(scriptName),
      scriptName,
      lineNumber: site.getLineNumber() ?? 0,
      columnNumber: column,
      column,
    });
  });
}
