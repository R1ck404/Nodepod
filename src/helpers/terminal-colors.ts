// How many colours the terminal has, by the environment variables that say so.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { requireInteger } from "./argument-errors.js";

type Environment = Record<string, string | undefined>;

// bits per colour
const NONE = 1;
const COLORS_16 = 4;
const COLORS_256 = 8;
const COLORS_16M = 24;

const TERMINALS: Record<string, number> = {
  eterm: COLORS_16, cons25: COLORS_16, console: COLORS_16, cygwin: COLORS_16, dtterm: COLORS_16, gnome: COLORS_16,
  hurd: COLORS_16, jfbterm: COLORS_16, konsole: COLORS_16, kterm: COLORS_16, mlterm: COLORS_16, putty: COLORS_16,
  st: COLORS_16, mosh: COLORS_16M, "rxvt-unicode-24bit": COLORS_16M, terminator: COLORS_16M, "xterm-kitty": COLORS_16M,
};
const RE_16_COLORS = /ansi|color|linux|direct|^con[0-9]*x[0-9]|^rxvt|^screen|^xterm|^vt100|^vt220/;

const CI_SERVICES: Record<string, number> = {
  APPVEYOR: COLORS_256,
  BUILDKITE: COLORS_256,
  CIRCLECI: COLORS_16M,
  DRONE: COLORS_256,
  GITEA_ACTIONS: COLORS_16M,
  GITHUB_ACTIONS: COLORS_16M,
  GITLAB_CI: COLORS_256,
  TRAVIS: COLORS_256,
};

const FORCED: Record<string, number> = { "": COLORS_16, 1: COLORS_16, true: COLORS_16, 2: COLORS_256, 3: COLORS_16M };

let warned = false;

function warnAboutIgnored(env: Environment): void {
  const ignored = ["NODE_DISABLE_COLORS", "NO_COLOR"].filter((name) => env[name] !== undefined);
  if (warned || ignored.length === 0) return;
  warned = true;
  (globalThis as any).process?.emitWarning?.(
    `The '${ignored.join("' and '")}' env is ignored due to the 'FORCE_COLOR' env being set.`,
    "Warning",
  );
}

/** What FORCE_COLOR asks for, if it is there. */
export function forcedColorDepth(env: Environment): number | undefined {
  if (env.FORCE_COLOR === undefined) return undefined;
  const depth = FORCED[env.FORCE_COLOR];
  if (!depth) return NONE;
  warnAboutIgnored(env);
  return depth;
}

/** Whether what is written to this stream should have colours. */
export function shouldColorize(stream: any): boolean {
  const forced = forcedColorDepth((globalThis as any).process?.env ?? {});
  if (forced !== undefined) return forced > 2;
  return !!stream?.isTTY && (typeof stream.getColorDepth !== "function" || stream.getColorDepth() > 2);
}

export function getColorDepth(env: Environment = (globalThis as any).process?.env ?? {}): number {
  const forced = forcedColorDepth(env);
  if (forced !== undefined) return forced;
  if (env.NODE_DISABLE_COLORS !== undefined || env.NO_COLOR !== undefined || env.TERM === "dumb") return NONE;
  if (env.TMUX) return COLORS_16M;
  if ("TF_BUILD" in env && "AGENT_NAME" in env) return COLORS_16;
  if ("CI" in env) {
    const service = Object.keys(CI_SERVICES).find((name) => name in env);
    return service ? CI_SERVICES[service] : env.CI_NAME === "codeship" ? COLORS_256 : NONE;
  }
  if ("TEAMCITY_VERSION" in env) {
    return /^(9\.(0*[1-9]\d*)\.|\d{2,}\.)/.test(env.TEAMCITY_VERSION!) ? COLORS_16 : NONE;
  }

  switch (env.TERM_PROGRAM) {
    case "iTerm.app":
      return !env.TERM_PROGRAM_VERSION || /^[0-2]\./.test(env.TERM_PROGRAM_VERSION) ? COLORS_256 : COLORS_16M;
    case "HyperTerm":
    case "MacTerm":
      return COLORS_16M;
    case "Apple_Terminal":
      return COLORS_256;
  }

  if (env.COLORTERM === "truecolor" || env.COLORTERM === "24bit") return COLORS_16M;
  if (env.TERM) {
    if (env.TERM.includes("truecolor")) return COLORS_16M;
    if (env.TERM.startsWith("xterm-256")) return COLORS_256;
    const name = env.TERM.toLowerCase();
    if (TERMINALS[name]) return TERMINALS[name];
    if (RE_16_COLORS.test(name)) return COLORS_16;
  }
  return env.COLORTERM ? COLORS_16 : NONE;
}

/** The arguments of hasColors(count, env), which can both be left out. */
export function parseColorCount(count?: number | Environment, env?: Environment): [count: number, env?: Environment] {
  if (env === undefined && (count === undefined || (typeof count === "object" && count !== null))) return [16, count];
  requireInteger(count, "count", 2);
  return [count, env];
}
