// `ps`: the programs that run. Packages that end a process with everything it
// started (tree-kill, pidtree, pstree.remy) ask it who started whom.

import { MOCK_IDS, MOCK_OS } from "../../constants/config.js";
import type { ProgramInfo } from "../../threading/worker-protocol.js";
import { fail } from "../shell-helpers.js";
import type { ShellCommand } from "../shell-types.js";

interface Column {
  title: string;
  value(program: ProgramInfo): string;
  /** Text starts at the left, numbers end at the right. */
  isText?: boolean;
}

const two = (value: number): string => String(value).padStart(2, "0");

function elapsed({ startedAt }: ProgramInfo): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${two(hours)}:` : ""}${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

function startTime({ startedAt }: ProgramInfo): string {
  const date = new Date(startedAt);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

const programName = ({ command }: ProgramInfo): string => command.split(" ", 1)[0].split("/").pop()!;

const number = (title: string, value: (program: ProgramInfo) => number | string): Column => ({
  title,
  value: (program) => String(value(program)),
});
const text = (title: string, value: (program: ProgramInfo) => string): Column => ({ title, value, isText: true });

const user = text("USER", () => MOCK_OS.USERNAME);
const line = (title: string): Column => text(title, ({ command }) => command);

const COLUMNS: Record<string, Column> = {
  pid: number("PID", ({ pid }) => pid),
  ppid: number("PPID", ({ parentPid }) => parentPid),
  pgid: number("PGID", ({ pid }) => pid),
  sid: number("SID", ({ pid }) => pid),
  uid: number("UID", () => MOCK_IDS.UID),
  user,
  euser: { ...user, title: "EUSER" },
  ruser: { ...user, title: "RUSER" },
  comm: text("COMMAND", programName),
  ucmd: text("CMD", programName),
  args: line("COMMAND"),
  command: line("COMMAND"),
  cmd: line("CMD"),
  tty: text("TT", () => "?"),
  tt: text("TT", () => "?"),
  tname: text("TTY", () => "?"),
  stat: text("STAT", () => "S"),
  state: text("S", () => "S"),
  s: text("S", () => "S"),
  c: number("C", () => 0),
  pcpu: number("%CPU", () => "0.0"),
  "%cpu": number("%CPU", () => "0.0"),
  pmem: number("%MEM", () => "0.0"),
  "%mem": number("%MEM", () => "0.0"),
  vsz: number("VSZ", () => 0),
  rss: number("RSS", () => 0),
  ni: number("NI", () => 0),
  time: number("TIME", () => "00:00:00"),
  cputime: number("TIME", () => "00:00:00"),
  etime: number("ELAPSED", elapsed),
  etimes: number("ELAPSED", ({ startedAt }) => Math.max(0, Math.floor((Date.now() - startedAt) / 1000))),
  start: number("STARTED", startTime),
  stime: number("STIME", startTime),
  lstart: number("STARTED", ({ startedAt }) => new Date(startedAt).toString().slice(0, 24)),
};

const SHORT = ["pid", "tname", "time", "ucmd"];
const FULL = ["user", "pid", "ppid", "c", "stime", "tname", "time", "cmd"];
const BSD = ["user", "pid", "pcpu", "pmem", "vsz", "rss", "tname", "stat", "start", "time", "args"];

// (their value is the rest of the word, or the next one)
const WITH_VALUE = /^-([aAdefFjlwy]*)([oOpCuUtg])(.*)$/;

export function createPsCommand(list: () => ProgramInfo[]): ShellCommand {
  return {
    name: "ps",
    async execute(args) {
      let columns: Column[] = [];
      let usual = SHORT;
      let hasTitles = true;
      const pids = new Set<number>();
      const parents = new Set<number>();
      const names = new Set<string>();
      const addNumbers = (to: Set<number>, value = ""): void => {
        for (const part of value.split(/[\s,]+/)) if (part) to.add(Number(part));
      };
      const addColumns = (value = ""): string | undefined => {
        // (after `=` comes a title)
        for (const part of value.match(/[^\s,]+/g) ?? []) {
          const [name] = part.split("=", 1);
          const column = COLUMNS[name];
          if (!column) return name;
          columns.push(part.length > name.length ? { ...column, title: part.slice(name.length + 1) } : column);
        }
        return undefined;
      };

      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const long = /^--([\w-]+)(?:=(.*))?$/.exec(arg);
        if (long) {
          const [, name, value] = long;
          if (name === "no-headers" || name === "no-heading" || name === "noheaders") hasTitles = false;
          else if (name === "ppid") addNumbers(parents, value ?? args[++i]);
          else if (name === "pid") addNumbers(pids, value ?? args[++i]);
          else if (name === "format") {
            const unknown = addColumns(value ?? args[++i]);
            if (unknown) return fail(`error: unknown user-defined format specifier "${unknown}"\n`);
          }
          continue;
        }
        const short = WITH_VALUE.exec(arg);
        if (short) {
          const [, flags, name, rest] = short;
          if (/[fF]/.test(flags)) usual = FULL;
          const value = rest || args[++i];
          if (name === "p") addNumbers(pids, value);
          else if (name === "C") value?.split(",").forEach((wanted) => names.add(wanted));
          else if (name === "o" || name === "O") {
            const unknown = addColumns(value);
            if (unknown) return fail(`error: unknown user-defined format specifier "${unknown}"\n`);
          }
          continue;
        }
        if (arg.startsWith("-")) {
          if (/[fF]/.test(arg)) usual = FULL;
          // (`ps -aux` is meant as `ps aux`)
          if (/u/.test(arg)) usual = BSD;
        } else if (/^[\d,]+$/.test(arg)) {
          addNumbers(pids, arg);
        } else {
          if (arg.includes("u")) usual = BSD;
          if (arg.includes("h")) hasTitles = false;
          const at = arg.indexOf("o");
          if (at >= 0) {
            const unknown = addColumns(arg.slice(at + 1) || args[++i]);
            if (unknown) return fail(`error: unknown user-defined format specifier "${unknown}"\n`);
          }
        }
      }

      const isChosen = pids.size > 0 || parents.size > 0 || names.size > 0;
      const programs = list().filter((program) =>
        !isChosen || pids.has(program.pid) || parents.has(program.parentPid) || names.has(programName(program)));
      if (!columns.length) columns = usual.map((name) => COLUMNS[name]);
      const rows = programs.map((program) => columns.map((column) => column.value(program)));
      const titles = columns.map(({ title }) => title);
      if (hasTitles && titles.some(Boolean)) rows.unshift(titles);
      const widths = columns.map((_, at) => Math.max(...rows.map((row) => row[at].length), 0));
      const stdout = rows.map((row) =>
        row.map((value, at) => {
          if (!columns[at].isText) return value.padStart(widths[at]);
          return at === row.length - 1 ? value : value.padEnd(widths[at]);
        }).join(" ") + "\n").join("");
      return { stdout, stderr: "", exitCode: programs.length ? 0 : 1 };
    },
  };
}
