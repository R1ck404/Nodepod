// node:sea. A program here is never one that is packed into a single
// executable, and Node says this about its files in that case too.

import { nodeError, requireString } from "../helpers/argument-errors.js";

const notPacked = (): Error =>
  nodeError(
    Error,
    "ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION",
    "Operation cannot be invoked when not in a single-executable application",
  );

export function isSea(): boolean {
  return false;
}

export function getRawAsset(key: string): never {
  requireString(key, "key");
  throw notPacked();
}

export function getAsset(key: string, encoding?: string): never {
  if (encoding !== undefined) requireString(encoding, "encoding");
  return getRawAsset(key);
}

export function getAssetAsBlob(key: string): never {
  return getRawAsset(key);
}

export function getAssetKeys(): never {
  throw notPacked();
}

export default {
  isSea,
  getAsset,
  getRawAsset,
  getAssetAsBlob,
  getAssetKeys,
};
