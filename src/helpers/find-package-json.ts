// module.findPackageJSON: the package.json a module belongs to

import { nodeError, requireString } from "./argument-errors.js";
import * as path from "../polyfills/path.js";
import { fileURLToPath, pathToFileURL, URL } from "../polyfills/url.js";

interface Files {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
  realpathSync(path: string): string;
  statSync(path: string): { isDirectory(): boolean };
}

const isDirectory = (files: Files, at: string): boolean => files.existsSync(at) && files.statSync(at).isDirectory();

// (a URL can be of any URL class)
const isURL = (value: any): boolean =>
  Boolean(value?.href && value.protocol && value.auth === undefined && value.path === undefined);

/** The nearest one in the directories above `from`, not looking past a node_modules. */
function nearest(files: Files, from: string): string | undefined {
  let directory = from;
  for (;;) {
    const parent = directory.endsWith("/") && directory !== "/" ? directory.replace(/\/+$/, "") || "/" : path.dirname(directory);
    if (parent === directory || parent.endsWith("/node_modules")) return undefined;
    directory = parent;
    const found = path.join(directory, "package.json");
    if (files.existsSync(found)) return found;
  }
}

function ofPackage(files: Files, specifier: string, base: string): string {
  const name = /^(@[^/]*\/)?[^/]*/.exec(specifier)![0];
  if (/^\.|%|\\/.test(name) || (specifier[0] === "@" && !specifier.includes("/"))) {
    throw nodeError(
      TypeError,
      "ERR_INVALID_MODULE_SPECIFIER",
      `Invalid module "${specifier}" is not a valid package name imported from ${base}`,
    );
  }
  // a package can import itself by its name
  const own = nearest(files, base);
  if (own) {
    const manifest = JSON.parse(files.readFileSync(own, "utf8")) as { name?: string; exports?: unknown };
    if (manifest.exports != null && manifest.name === name) return own;
  }
  for (let directory = path.dirname(base); ; directory = path.dirname(directory)) {
    const found = path.join(directory, "node_modules", name);
    if (isDirectory(files, found)) return path.join(found, "package.json");
    if (directory === "/") break;
  }
  throw nodeError(Error, "ERR_MODULE_NOT_FOUND", `Cannot find package '${name}' imported from ${base}`);
}

/**
 * Of a package name: that package's own file. Of a path or a file URL: that of
 * the package the file is in. `base` is the file that asks.
 */
export function findPackageJSON(files: Files, specifier: unknown, base: unknown): string | undefined {
  const wanted = `${specifier}`;
  let parent = base as InstanceType<typeof URL>;
  if (!isURL(base)) {
    requireString(base, "base");
    parent = path.isAbsolute(base) ? pathToFileURL(base) : new URL(base);
  }
  if (wanted && wanted[0] !== "." && wanted[0] !== "/" && !URL.canParse(wanted)) {
    return ofPackage(files, wanted, fileURLToPath(parent));
  }
  const url = wanted[0] === "." ? new URL(wanted, parent) : URL.canParse(wanted) ? new URL(wanted) : new URL(wanted, "file:");
  const target = fileURLToPath(url);
  if (!files.existsSync(target)) {
    throw Object.assign(
      nodeError(Error, "ERR_MODULE_NOT_FOUND", `Cannot find module '${target}' imported from ${parent.protocol === "file:" ? fileURLToPath(parent) : parent}`),
      { url: url.href },
    );
  }
  return nearest(files, isDirectory(files, target) ? target : files.realpathSync(target));
}
