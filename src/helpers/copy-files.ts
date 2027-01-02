// What fs.cp does, in steps: a filter may need time to answer.

import { ERRNO } from "../constants/errno.js";
import { posix } from "../polyfills/path.js";
import { nodeError, received, requireBoolean, requireFunction, requireInteger, requireObject } from "./argument-errors.js";
import { describedError } from "./described-error.js";
import type { FileStat } from "../memory-volume.js";

type Filter = (src: string, dest: string) => unknown;

export interface CopyOptions {
  dereference: boolean;
  errorOnExist: boolean;
  filter?: Filter;
  force: boolean;
  mode: number;
  preserveTimestamps: boolean;
  recursive: boolean;
  verbatimSymlinks: boolean;
}

/** The functions of fs that it uses. */
export interface CopyFiles {
  chmodSync(path: string, mode: number): void;
  copyFileSync(src: string, dest: string, mode?: number): void;
  existsSync(path: string): boolean;
  lstatSync(path: string, options?: { throwIfNoEntry?: boolean }): FileStat | undefined;
  mkdirSync(path: string, options?: { recursive?: boolean }): unknown;
  readdirSync(path: string): string[];
  readlinkSync(path: string): string;
  realpathSync(path: string): string;
  statSync(path: string, options?: { throwIfNoEntry?: boolean }): FileStat | undefined;
  symlinkSync(target: string, path: string): void;
  unlinkSync(path: string): void;
  utimesSync(path: string, atime: Date, mtime: Date): void;
}

const DEFAULTS: CopyOptions = {
  dereference: false,
  errorOnExist: false,
  force: true,
  mode: 0,
  preserveTimestamps: false,
  recursive: false,
  verbatimSymlinks: false,
};
const SWITCHES = ["dereference", "errorOnExist", "force", "preserveTimestamps", "recursive", "verbatimSymlinks"] as const;

export function toCopyOptions(given: unknown): CopyOptions {
  if (given === undefined) return DEFAULTS;
  requireObject(given, "options");
  const options: CopyOptions = { ...DEFAULTS, ...given };
  for (const name of SWITCHES) requireBoolean(options[name], `options.${name}`);
  options.mode ??= 0;
  requireInteger(options.mode, "mode", 0, 7);
  if (options.dereference && options.verbatimSymlinks) {
    const message = 'Option "dereference" cannot be used in combination with option "verbatimSymlinks"';
    throw nodeError(TypeError, "ERR_INCOMPATIBLE_OPTION_PAIR", message);
  }
  if (options.filter !== undefined) requireFunction(options.filter, "options.filter");
  return options;
}

const REFUSALS = {
  ERR_FS_CP_DIR_TO_NON_DIR: ["EISDIR", "Cannot overwrite non-directory with directory"],
  ERR_FS_CP_EEXIST: ["EEXIST", "Target already exists"],
  ERR_FS_CP_EINVAL: ["EINVAL", "Invalid src or dest"],
  ERR_FS_CP_NON_DIR_TO_DIR: ["ENOTDIR", "Cannot overwrite directory with non-directory"],
  ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY: ["EINVAL", "Cannot overwrite symlink in subdirectory of self"],
  ERR_FS_EISDIR: ["EISDIR", "Path is a directory"],
} as const;

function refusal(code: keyof typeof REFUSALS, message: string, path: string): Error {
  const [reason, text] = REFUSALS[code];
  return describedError(code, text, { code: reason, message, path, syscall: "cp", errno: ERRNO[reason] });
}

const isIn = (directory: string, path: string): boolean => path === directory || path.startsWith(directory === "/" ? "/" : `${directory}/`);

/**
 * Copies `src` to `dest`, which `resolve` makes absolute. It gives what the
 * filter answers, and goes on with whether that is a yes.
 */
export function* copySteps(
  files: CopyFiles,
  resolve: (path: string) => string,
  src: string,
  dest: string,
  options: CopyOptions,
): Generator<unknown, void, boolean> {
  const { filter, recursive } = options;
  const stat = options.dereference ? files.statSync : files.lstatSync;
  const targetOf = (link: string, text: string): string => posix.resolve(resolve(posix.dirname(link)), text);

  /** What is at both, if the one can go where the other is. */
  const compare = (from: string, to: string): [source: FileStat, target: FileStat | undefined] => {
    const source = stat(from)!;
    const target = stat(to, { throwIfNoEntry: false });
    if (!target) return [source, target];
    if (target.ino === source.ino && target.dev === source.dev) {
      throw refusal("ERR_FS_CP_EINVAL", "src and dest cannot be the same", to);
    }
    if (source.isDirectory() && !target.isDirectory()) {
      throw refusal("ERR_FS_CP_DIR_TO_NON_DIR", `cannot overwrite non-directory ${to} with directory ${from}`, to);
    }
    if (!source.isDirectory() && target.isDirectory()) {
      throw refusal("ERR_FS_CP_NON_DIR_TO_DIR", `cannot overwrite directory ${to} with non-directory ${from}`, to);
    }
    return [source, target];
  };

  /** Refuses to copy a directory into itself, which would never end. */
  const requireOutside = (directory: string, to: string): void => {
    let parent = resolve(to);
    while (!files.existsSync(parent)) parent = posix.dirname(parent);
    if (isIn(files.realpathSync(directory), files.realpathSync(parent))) {
      throw refusal("ERR_FS_CP_EINVAL", `cannot copy ${directory} to a subdirectory of self ${to}`, to);
    }
  };

  const copyFile = (source: FileStat, target: FileStat | undefined, from: string, to: string): void => {
    if (target) {
      if (!options.force) {
        if (options.errorOnExist) throw refusal("ERR_FS_CP_EEXIST", `${to} already exists`, to);
        return;
      }
      files.unlinkSync(to);
    }
    files.copyFileSync(from, to, options.mode);
    if (options.preserveTimestamps) files.utimesSync(to, source.atime, source.mtime);
  };

  const copyLink = (target: FileStat | undefined, from: string, to: string): void => {
    const text = files.readlinkSync(from);
    // (so that it still leads to the same)
    const leadsTo = targetOf(from, text);
    if (target?.isSymbolicLink()) {
      const before = targetOf(to, files.readlinkSync(to));
      // (Node doesn't copy one a second time either, which is of no use)
      if (before !== leadsTo) {
        if (isIn(leadsTo, before)) throw refusal("ERR_FS_CP_EINVAL", `cannot copy ${leadsTo} to a subdirectory of self ${before}`, to);
        if (isIn(before, leadsTo) && files.statSync(to, { throwIfNoEntry: false })?.isDirectory()) {
          throw refusal("ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY", `cannot overwrite ${before} with ${leadsTo}`, to);
        }
      }
      files.unlinkSync(to);
    }
    files.symlinkSync(options.verbatimSymlinks ? text : leadsTo, to);
  };

  function* copy(from: string, to: string, [source, target]: [FileStat, FileStat | undefined]): Generator<unknown, void, boolean> {
    if (source.isSymbolicLink()) return copyLink(target, from, to);
    if (!source.isDirectory()) return copyFile(source, target, from, to);
    if (!target) files.mkdirSync(to);
    for (const name of files.readdirSync(from)) {
      const childFrom = posix.join(from, name);
      const childTo = posix.join(to, name);
      if (filter && !(yield filter(childFrom, childTo))) continue;
      yield* copy(childFrom, childTo, compare(childFrom, childTo));
    }
    if (!target) files.chmodSync(to, source.mode & 0o7777);
  }

  if (filter && !(yield filter(src, dest))) return;
  const both = compare(src, dest);
  if (both[0].isDirectory()) {
    requireOutside(src, dest);
    if (!recursive) throw refusal("ERR_FS_EISDIR", `${src} is a directory (not copied)`, src);
  }
  if (!files.existsSync(posix.dirname(dest))) files.mkdirSync(posix.dirname(dest), { recursive: true });
  yield* copy(src, dest, both);
}

/** Goes through the steps at once. */
export function copySync(steps: Generator<unknown, void, boolean>): void {
  for (let step = steps.next(); !step.done; step = steps.next(!!step.value)) {
    if (typeof (step.value as PromiseLike<unknown> | null)?.then !== "function") continue;
    const message = `Expected boolean to be returned from the "filter" function but got ${received(step.value)}.`;
    throw nodeError(TypeError, "ERR_INVALID_RETURN_VALUE", message);
  }
}

/** Goes through the steps, and waits for the filter. */
export async function copyAsync(steps: Generator<unknown, void, boolean>): Promise<void> {
  for (let step = steps.next(); !step.done; step = steps.next(!!(await step.value)));
}
