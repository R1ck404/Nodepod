// What kind of stream something is and how far it got, whoever made it.

const has = (value: any, ...methods: string[]): boolean => methods.every((name) => typeof value[name] === "function");

export const isReadableNodeStream = (s: any, strict = false): boolean =>
  !!s &&
  has(s, "pipe", "on") &&
  (!strict || has(s, "pause", "resume")) &&
  // a Writable has pipe() too, and one side of a Duplex can be missing
  (!s._writableState || (!!s._readableState && s._readableState.readable !== false));

export const isWritableNodeStream = (s: any): boolean =>
  !!s && has(s, "write", "on") && (!s._readableState || s._writableState?.writable !== false);

export const isDuplexNodeStream = (s: any): boolean => !!s && !!s._readableState && has(s, "pipe", "on", "write");

export const isNodeStream = (s: any): boolean =>
  !!s && !!(s._readableState || s._writableState || has(s, "write", "on") || has(s, "pipe", "on"));

export const isReadableStream = (s: any): s is ReadableStream =>
  !!s && !isNodeStream(s) && has(s, "pipeThrough", "getReader", "cancel");

export const isWritableStream = (s: any): s is WritableStream => !!s && !isNodeStream(s) && has(s, "getWriter", "abort");

export const isTransformStream = (s: any): s is ReadableWritablePair =>
  !!s && !isNodeStream(s) && typeof s.readable === "object" && typeof s.writable === "object";

export const isWebStream = (s: any): boolean => isReadableStream(s) || isWritableStream(s) || isTransformStream(s);

export const isIterable = (s: any, onlyAsync = false): boolean =>
  s != null && (typeof s[Symbol.asyncIterator] === "function" || (!onlyAsync && typeof s[Symbol.iterator] === "function"));

// objects with a destroy() of their own that doesn't set `destroyed`
const destroyedByUs = new WeakSet<object>();

export const isDestroyed = (s: any): boolean =>
  !!(s.destroyed || destroyedByUs.has(s) || (s._writableState || s._readableState)?.destroyed);

/** All was read, and 'end' was emitted. Null when the stream doesn't tell. */
export function isReadableFinished(s: any): boolean | null {
  if (!isReadableNodeStream(s)) return null;
  const state = s._readableState;
  if (state?.errored) return false;
  return typeof state?.endEmitted === "boolean" ? state.endEmitted : null;
}

/** All was written. Null when the stream doesn't tell. */
export function isWritableFinished(s: any): boolean | null {
  if (!isWritableNodeStream(s)) return null;
  if (s.writableFinished === true) return true;
  const state = s._writableState;
  if (state?.errored) return false;
  return typeof state?.finished === "boolean" ? state.finished : null;
}

export const canRead = (s: any): boolean =>
  typeof s?.readable === "boolean" && !isDestroyed(s) && isReadableNodeStream(s) && s.readable && !isReadableFinished(s);

export const canWrite = (s: any): boolean =>
  typeof s?.writable === "boolean" &&
  !isDestroyed(s) &&
  isWritableNodeStream(s) &&
  s.writable &&
  !(s.writableEnded ?? s._writableState?.ended);

/** A request of `http`, or what packages make that looks like one. */
export const isRequest = (s: any): boolean => !!s?.setHeader && typeof s.abort === "function";

/** Ends any kind of stream at once: with an AbortError if it wasn't done yet. */
export function destroyStream(s: any, error?: unknown): void {
  if (!s || isDestroyed(s)) return;
  if (!error && (canRead(s) || canWrite(s))) error = abortError();
  if (isRequest(s)) s.abort();
  else if (typeof s.destroy === "function") s.destroy(error);
  else if (typeof s.close === "function") s.close();
  else {
    queueMicrotask(() => {
      if (error) s.emit("error", error);
      queueMicrotask(() => s.emit("close"));
    });
  }
  if (!s.destroyed) destroyedByUs.add(s);
}

export function abortError(cause?: unknown): Error & { code: string } {
  const error = new Error("The operation was aborted", cause === undefined ? undefined : { cause });
  return Object.assign(error, { name: "AbortError", code: "ABORT_ERR" });
}

/** Calls `listener` once when the signal aborts; the result stops waiting for that. */
export function onAbort(signal: AbortSignal, listener: () => void): () => void {
  signal.addEventListener("abort", listener, { once: true });
  return () => signal.removeEventListener("abort", listener);
}
