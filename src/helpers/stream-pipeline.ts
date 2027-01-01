// stream.pipeline: joins streams, generator functions, iterables and web
// streams, and ends them together. Follows Node's
// lib/internal/streams/pipeline.js.

import { invalidArgType, nodeError, received, requireSignal } from "./argument-errors.js";
import {
  abortError,
  canRead,
  destroyStream,
  isIterable,
  isNodeStream,
  isReadableFinished,
  isReadableNodeStream,
  isReadableStream,
  isTransformStream,
  isWebStream,
  onAbort,
} from "./stream-checks.js";
import { endOfStream, prematureClose } from "./stream-finished.js";

export interface PipelineOptions {
  signal?: AbortSignal;
  /** false: the last stream stays open when the first one ends */
  end?: boolean;
}

/** The classes of `stream`, which itself uses this file. */
export interface StreamKinds {
  PassThrough: new (options?: object) => any;
  duplexFrom(source: unknown): any;
}

type Finish = (error?: any) => void;

const noIterable = (what: string, name: string, value: unknown) =>
  nodeError(
    TypeError,
    "ERR_INVALID_RETURN_VALUE",
    `Expected ${what} to be returned from the "${name}" function but got ${received(value)}.`,
  );

export function pipelineImpl(
  kinds: StreamKinds,
  streams: any[],
  callback: (error?: any, value?: unknown) => void,
  options: PipelineOptions = {},
): any {
  if (streams.length === 1 && Array.isArray(streams[0])) streams = streams[0];
  if (streams.length < 2) {
    throw nodeError(TypeError, "ERR_MISSING_ARGS", 'The "streams" argument must be specified');
  }
  const outerSignal = options.signal;
  requireSignal(outerSignal, "options.signal");
  const controller = new AbortController();
  const { signal } = controller;

  let error: any;
  let value: unknown;
  let called = false;
  // how many of the connections are still busy
  let busy = 0;
  const destroys: Array<(error?: any) => void> = [];
  const cleanups: Array<() => void> = [];

  const settle = (problem: any, last: boolean) => {
    if (problem && (!error || error.code === "ERR_STREAM_PREMATURE_CLOSE")) error = problem;
    if (!error && !last) return;
    for (const destroy of destroys.splice(0)) destroy(error);
    stopWatching?.();
    controller.abort();
    if (last && !called) {
      called = true;
      if (!error) for (const cleanup of cleanups) cleanup();
      queueMicrotask(() => callback(error, value));
    }
  };
  const finish: Finish = (problem) => settle(problem, --busy === 0);
  const fail: Finish = (problem) => settle(problem, false);
  const abort = () => settle(abortError(outerSignal!.reason), busy === 0);
  const stopWatching = outerSignal ? onAbort(outerSignal, abort) : undefined;

  // destroys a stream that isn't done when another one fails
  const watch = (stream: any, reading: boolean, writing: boolean, isLast: boolean) => {
    let done = false;
    stream.on("close", () => (done = true));
    const cleanup = endOfStream(stream, { readable: reading, writable: writing }, (problem) => (done = !problem));
    destroys.push((problem) => {
      if (done) return;
      done = true;
      destroyStream(
        stream,
        problem || nodeError(Error, "ERR_STREAM_DESTROYED", "Cannot call pipe after a stream was destroyed"),
      );
    });
    if (isLast) cleanups.push(cleanup);
  };

  let current: any;
  for (let i = 0; i < streams.length; i++) {
    const stream = streams[i];
    const isLast = i === streams.length - 1;
    const end = !isLast || options.end !== false;

    if (isNodeStream(stream)) {
      const staysReadable = isLast && canRead(stream);
      if (end) watch(stream, !isLast, i > 0, staysReadable);
      const onError = (problem: any) => {
        if (problem && problem.name !== "AbortError" && problem.code !== "ERR_STREAM_PREMATURE_CLOSE") fail(problem);
      };
      stream.on("error", onError);
      if (staysReadable) cleanups.push(() => stream.removeListener("error", onError));
    }

    if (i === 0) {
      if (typeof stream === "function") {
        current = stream({ signal });
        if (!isIterable(current)) throw noIterable("Iterable, AsyncIterable or Stream", "source", current);
      } else if (isIterable(stream) || isReadableNodeStream(stream) || isTransformStream(stream)) current = stream;
      else current = kinds.duplexFrom(stream);
    } else if (typeof stream === "function") {
      current = stream(iterableOf(isTransformStream(current) ? current.readable : current), { signal });
      if (!isLast) {
        if (!isIterable(current, true)) throw noIterable("AsyncIterable", `transform[${i - 1}]`, current);
        continue;
      }
      // what the last function gives can be read from this
      const result = current;
      const output = new kinds.PassThrough({ objectMode: true });
      if (typeof result?.then === "function") {
        busy++;
        result.then(
          (given: unknown) => {
            value = given;
            if (given != null) output.write(given);
            if (end) output.end();
            queueMicrotask(finish);
          },
          (problem: unknown) => {
            output.destroy(problem);
            queueMicrotask(() => finish(problem));
          },
        );
      } else if (isIterable(result, true) || isTransformStream(result)) {
        busy++;
        void pumpToNode(isTransformStream(result) ? result.readable : result, output, finish, end);
      } else throw noIterable("AsyncIterable or Promise", "destination", result);
      current = output;
      watch(output, false, true, true);
    } else if (isNodeStream(stream)) {
      if (isReadableNodeStream(current)) {
        busy += 2;
        const cleanup = pipe(current, stream, finish, fail, end);
        if (isLast && canRead(stream)) cleanups.push(cleanup);
      } else {
        const source = isTransformStream(current) ? current.readable : current;
        if (!isReadableStream(source) && !isIterable(source)) throw notReadable(source);
        busy++;
        void pumpToNode(iterableOf(source), stream, finish, end);
      }
      current = stream;
    } else if (isWebStream(stream)) {
      busy++;
      const source = iterableOf(isTransformStream(current) ? current.readable : current);
      void pumpToWeb(source, isTransformStream(stream) ? stream.writable : stream, finish, end);
      current = stream;
    } else current = kinds.duplexFrom(stream);
  }

  if (outerSignal?.aborted) queueMicrotask(abort);
  return current;
}

const notReadable = (value: unknown) =>
  invalidArgType("val", "an instance of Readable, Iterable, AsyncIterable, ReadableStream, or TransformStream", value);

function iterableOf(source: any): AsyncIterable<unknown> {
  if (isIterable(source)) return source;
  // (not every browser can iterate its own streams)
  if (isReadableStream(source)) return readAll(source);
  throw notReadable(source);
}

export async function* readAll(stream: ReadableStream): AsyncGenerator<unknown> {
  const reader = stream.getReader();
  let done = false;
  try {
    while (true) {
      const next = await reader.read();
      done = next.done;
      if (done) return;
      yield next.value;
    }
  } finally {
    if (!done) await reader.cancel();
    reader.releaseLock();
  }
}

function pipe(source: any, target: any, finish: Finish, fail: Finish, end: boolean): () => void {
  let ended = false;
  target.on("close", () => {
    // closed before the source was done
    if (!ended) fail(prematureClose());
  });
  source.pipe(target, { end: false });
  if (end) {
    const endTarget = () => {
      ended = true;
      target.end();
    };
    if (isReadableFinished(source)) queueMicrotask(endTarget);
    else source.once("end", endTarget);
  } else finish();

  endOfStream(source, { readable: true, writable: false }, (error: any) => {
    const state = source._readableState;
    if (error?.code === "ERR_STREAM_PREMATURE_CLOSE" && state?.ended && !state.errored) {
      // some streams emit 'close' before 'end'
      source.once("end", () => finish()).once("error", finish);
    } else finish(error);
  });
  return endOfStream(target, { readable: false, writable: true }, finish);
}

async function pumpToNode(source: AsyncIterable<unknown>, target: any, finish: Finish, end: boolean): Promise<void> {
  let error: any;
  let wake: (() => void) | undefined;
  const resume = (problem?: any) => {
    if (problem) error = problem;
    wake?.();
    wake = undefined;
  };
  const wait = async () => {
    if (!error) await new Promise<void>((resolve) => (wake = resolve));
    if (error) throw error;
  };
  const onDrain = () => resume();
  target.on("drain", onDrain);
  let finished = false;
  const cleanup = endOfStream(target, { readable: false }, (problem) => {
    finished = true;
    resume(problem);
  });
  try {
    if (target.writableNeedDrain) await wait();
    for await (const chunk of source) {
      if (error) throw error;
      if (target.write(chunk) === false) await wait();
    }
    if (end) {
      target.end();
      if (!finished) await wait();
    }
    finish();
  } catch (problem) {
    finish(problem);
  } finally {
    cleanup();
    target.removeListener("drain", onDrain);
  }
}

async function pumpToWeb(source: AsyncIterable<unknown>, target: WritableStream, finish: Finish, end: boolean): Promise<void> {
  const writer = target.getWriter();
  try {
    for await (const chunk of source) {
      await writer.ready;
      writer.write(chunk).catch(() => {});
    }
    await writer.ready;
    if (end) await writer.close();
    finish();
  } catch (error) {
    await writer.abort(error).catch(() => {});
    finish(error);
  }
}
