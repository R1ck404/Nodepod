// stream.finished: when a stream is done, and with what error. Follows Node's
// lib/internal/streams/end-of-stream.js.

import { invalidArgType, nodeError, requireFunction, requireObject, requireSignal } from "./argument-errors.js";
import {
  abortError,
  isNodeStream,
  isReadableFinished,
  isReadableNodeStream,
  isRequest,
  isWritableFinished,
  isWritableNodeStream,
  onAbort,
} from "./stream-checks.js";

export interface FinishedOptions {
  /** false: an error isn't waited for */
  error?: boolean;
  readable?: boolean;
  writable?: boolean;
  signal?: AbortSignal;
}

type Done = (error?: Error | null) => void;

const nothing = () => {};

export const prematureClose = () => nodeError(Error, "ERR_STREAM_PREMATURE_CLOSE", "Premature close");

export function endOfStream(stream: any, options: FinishedOptions | Done | null | undefined, callback?: Done): () => void {
  if (typeof options === "function") {
    callback = options;
    options = {};
  } else if (options == null) {
    options = {};
  } else requireObject(options, "options");
  requireFunction(callback, "callback");
  const { signal } = options;
  requireSignal(signal, "options.signal");

  let waiting = true;
  let stopAborting = nothing;
  const done = (error?: Error | null) => {
    if (!waiting) return;
    waiting = false;
    stopAborting();
    if (error === undefined) callback.call(stream);
    else callback.call(stream, error);
  };
  const abort = () => {
    cleanup();
    callback.call(stream, abortError(signal!.reason));
  };

  if (!isNodeStream(stream)) {
    // (only a reader or writer of a web stream can tell when that is done)
    throw invalidArgType("stream", "an instance of Stream", stream);
  }

  const readable = options.readable ?? isReadableNodeStream(stream);
  const writable = options.writable ?? isWritableNodeStream(stream);
  let readableDone = isReadableFinished(stream);
  let writableDone = isWritableFinished(stream);

  const onFinish = () => {
    writableDone = true;
    if (!readable || readableDone) done();
  };
  const onEnd = () => {
    readableDone = true;
    if (!writable || writableDone) done();
  };
  const onClose = () => {
    const error = stream.errored ?? stream._writableState?.errored ?? stream._readableState?.errored;
    if (error && typeof error !== "boolean") done(error);
    else if (readable && !readableDone && isReadableNodeStream(stream, true) && !isReadableFinished(stream)) {
      done(prematureClose());
    } else if (writable && !writableDone && !isWritableFinished(stream)) done(prematureClose());
    else done();
  };
  // a stream from before there was a 'finish' event
  const onLegacyEnd = () => {
    if (!stream.writable) onFinish();
  };

  const listeners: Array<[string, (...args: any[]) => void]> = [
    ["end", onEnd],
    ["finish", onFinish],
    ["close", onClose],
  ];
  if (options.error !== false) listeners.push(["error", done]);
  if (isRequest(stream)) listeners.push(["complete", onFinish], ["abort", onClose]);
  else if (writable && !stream._writableState) listeners.push(["end", onLegacyEnd], ["close", onLegacyEnd]);
  if (typeof stream.aborted === "boolean") listeners.push(["aborted", onClose]);
  for (const [name, listener] of listeners) stream.on(name, listener);

  const sideDone = (wanted: boolean, done: boolean | null, state: unknown, open: unknown): boolean =>
    !wanted || !!done || (!state && open === false);
  if (stream.closed === true) queueMicrotask(onClose);
  else if (stream.errored) queueMicrotask(() => done(stream.errored));
  else if (
    (readable || writable) &&
    sideDone(readable, readableDone, stream._readableState, stream.readable) &&
    sideDone(writable, writableDone, stream._writableState, stream.writable)
  ) {
    queueMicrotask(() => done());
  }

  const cleanup = () => {
    waiting = false;
    stopAborting();
    for (const [name, listener] of listeners) stream.removeListener(name, listener);
  };
  if (signal?.aborted) queueMicrotask(abort);
  else if (signal) stopAborting = onAbort(signal, abort);
  return cleanup;
}
