// The errors of the operating system that Node gives a code of its own.

import { nodeError } from "./argument-errors.js";
import { withName } from "./class-names.js";

class SystemError extends Error {
  static { withName("SystemError", this); }
}
Object.defineProperty(SystemError.prototype, "name", { value: "SystemError", writable: true, configurable: true });

export interface ErrorInfo {
  code: string;
  message: string;
  path?: string;
  syscall: string;
  errno: number;
}

/** `Path is a directory: rm returned EISDIR (is a directory) /x`, for the code `ERR_FS_EISDIR`. */
export function describedError(code: string, text: string, info: ErrorInfo): Error & { code: string; info: ErrorInfo } {
  const { errno, syscall, path } = info;
  const message = `${text}: ${syscall} returned ${info.code} (${info.message})${path === undefined ? "" : ` ${path}`}`;
  return Object.assign(nodeError(SystemError, code, message), { info, errno, syscall, ...(path === undefined ? {} : { path }) });
}
