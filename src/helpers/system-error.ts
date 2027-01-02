// The errors of the operating system, as Node reports them.

import { SYSTEM_ERRORS } from "../constants/errno.js";

export interface SystemError extends Error {
  errno: number;
  code: string;
  syscall: string;
  path?: string;
  dest?: string;
}

/** `ENOENT: no such file or directory, open '/x'` */
export function makeSystemError(code: string, syscall: string, path?: string, dest?: string): SystemError {
  const [errno, [, text]] = SYSTEM_ERRORS.find(([, [name]]) => name === code)!;
  let message = `${code}: ${text}, ${syscall}`;
  if (path !== undefined) message += ` '${path}'`;
  if (dest !== undefined) message += ` -> '${dest}'`;
  const error = Object.assign(new Error(message), { errno, code, syscall }) as SystemError;
  if (path !== undefined) error.path = path;
  if (dest !== undefined) error.dest = dest;
  return error;
}

/** `spawn nope ENOENT`: one that a call into the system gave, without a path in its text. */
export function makeCallError(code: string, syscall: string): SystemError {
  const [errno] = SYSTEM_ERRORS.find(([, [name]]) => name === code)!;
  return Object.assign(new Error(`${syscall} ${code}`), { errno, code, syscall }) as SystemError;
}
