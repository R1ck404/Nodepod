// Readable.from, Duplex.from and stream.compose: one stream made from
// something else. Follows from.js, duplexify.js and compose.js in Node's
// lib/internal/streams.

import { invalidArgType, nodeError, received } from "./argument-errors.js";
import {
  abortError,
  canRead,
  canWrite,
  destroyStream,
  isDuplexNodeStream,
  isIterable,
  isNodeStream,
  isReadableNodeStream,
  isReadableStream,
  isTransformStream,
  isWebStream,
  isWritableNodeStream,
  isWritableStream,
} from "./stream-checks.js";
import { endOfStream } from "./stream-finished.js";
import { pipelineImpl } from "./stream-pipeline.js";

type Callback = (error?: any) => void;
type StreamClass = (new (options?: object) => any) & Record<string, any>;

/** The classes of `stream`, which itself uses this file. */
export interface StreamClasses {
  Readable: StreamClass;
  Writable: StreamClass;
  Duplex: StreamClass;
  PassThrough: StreamClass;
}

/** A stream that reads from an iterable, one value at a time. */
export function readableFrom(Kind: StreamClass, source: any, options?: object): any {
  if (typeof source === "string" || (source instanceof Uint8Array && "readUInt8" in source)) {
    return new Kind({
      objectMode: true,
      ...options,
      read(this: any) {
        this.push(source);
        this.push(null);
      },
    });
  }
  const isAsync = typeof source?.[Symbol.asyncIterator] === "function";
  if (!isAsync && typeof source?.[Symbol.iterator] !== "function") {
    throw invalidArgType("iterable", "an instance of Iterable", source);
  }
  const iterator: any = isAsync ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
  const stream = new Kind({ objectMode: true, highWaterMark: 1, ...options });

  // gives the value to the stream: whether it has room for more
  const give = (value: unknown): boolean => {
    if (value === null) throw nodeError(TypeError, "ERR_STREAM_NULL_VALUES", "May not write null values to stream");
    return stream.push(value);
  };
  const readLater = async (next: any) => {
    try {
      while (true) {
        const { value, done } = await next;
        if (done) {
          stream.push(null);
          return;
        }
        // (a plain iterator can give promises)
        if (!give(isAsync ? value : await value)) break;
        next = iterator.next();
      }
      reading = false;
    } catch (error) {
      reading = false;
      stream.destroy(error);
    }
  };
  let reading = false;
  stream._read = () => {
    if (reading) return;
    reading = true;
    if (isAsync) {
      void readLater(iterator.next());
      return;
    }
    try {
      while (true) {
        const next = iterator.next();
        if (next.done) {
          stream.push(null);
          return;
        }
        if (typeof next.value?.then === "function") {
          void readLater(next);
          return;
        }
        if (!give(next.value)) break;
      }
      reading = false;
    } catch (error) {
      reading = false;
      stream.destroy(error);
    }
  };

  const close = async (error: unknown) => {
    if (error != null && typeof iterator.throw === "function") {
      const { value, done } = await iterator.throw(error);
      await value;
      if (done) return;
    }
    if (typeof iterator.return === "function") {
      const { value } = await iterator.return();
      await value;
    }
  };
  const destroy = stream._destroy;
  stream._destroy = (error: unknown, callback: Callback) => {
    close(error).then(
      () => destroy.call(stream, error, callback),
      (problem) => destroy.call(stream, problem || error, callback),
    );
  };
  return stream;
}

/** Duplex.from */
export function duplexFrom(kinds: StreamClasses, body: any, name = "body"): any {
  const { Readable, Writable, Duplex } = kinds;
  if (isDuplexNodeStream(body)) return body;
  if (isReadableNodeStream(body)) return joinSides(kinds, body, undefined);
  if (isWritableNodeStream(body)) return joinSides(kinds, undefined, body);
  if (isReadableStream(body)) return joinSides(kinds, Readable.fromWeb(body), undefined);
  if (isWritableStream(body)) return joinSides(kinds, undefined, Writable.fromWeb(body));

  if (typeof body === "function") {
    const { value, write, final, destroy } = callWithWrites(body);
    if (isDuplexNodeStream(value)) return value;
    if (isIterable(value)) return readableFrom(Duplex, value, { objectMode: true, write, final, destroy });
    if (typeof value?.then === "function") {
      const result = (value as Promise<unknown>).then((given) => {
        if (given != null) {
          throw nodeError(
            TypeError,
            "ERR_INVALID_RETURN_VALUE",
            `Expected nully to be returned from the "body" function but got ${received(given)}.`,
          );
        }
      });
      const stream = new Duplex({
        objectMode: true,
        readable: false,
        write,
        final(callback: Callback) {
          final(() => result.then(() => callback(null), callback));
        },
        destroy,
      });
      result.catch((error) => destroyStream(stream, error));
      return stream;
    }
    throw nodeError(
      TypeError,
      "ERR_INVALID_RETURN_VALUE",
      `Expected Iterable, AsyncIterable or AsyncFunction to be returned from the "${name}" function but got ${received(value)}.`,
    );
  }

  if (typeof Blob !== "undefined" && body instanceof Blob) return duplexFrom(kinds, body.arrayBuffer());
  if (isIterable(body)) return readableFrom(Duplex, body, { objectMode: true, writable: false });
  if (isReadableStream(body?.readable) && isWritableStream(body?.writable)) return Duplex.fromWeb(body);
  if (typeof body?.writable === "object" || typeof body?.readable === "object") {
    const side = (given: any, isKind: (stream: any) => boolean) =>
      given ? (isKind(given) ? given : duplexFrom(kinds, given)) : undefined;
    return joinSides(
      kinds,
      side(body.readable, (stream) => isReadableNodeStream(stream)),
      side(body.writable, isWritableNodeStream),
    );
  }
  if (typeof body?.then === "function") {
    const stream = new Duplex({ objectMode: true, writable: false, read() {} });
    (body as Promise<unknown>).then(
      (value) => {
        if (value != null) stream.push(value);
        stream.push(null);
      },
      (error) => destroyStream(stream, error),
    );
    return stream;
  }
  throw invalidArgType(
    name,
    "of type function or an instance of Blob, ReadableStream, WritableStream, Stream, Iterable, AsyncIterable, or Promise or { readable, writable } pair",
    body,
  );
}

/** Calls `fn` with an iterable of what is written later on. */
function callWithWrites(fn: (source: AsyncIterable<unknown>, options: { signal: AbortSignal }) => any) {
  type Step = { chunk?: unknown; done: boolean; callback: Callback };
  const controller = new AbortController();
  const { signal } = controller;
  let give!: (step: Step) => void;
  let next = new Promise<Step>((resolve) => (give = resolve));
  async function* written() {
    while (true) {
      const { chunk, done, callback } = await next;
      if (!done) next = new Promise((resolve) => (give = resolve));
      queueMicrotask(() => callback());
      if (done) return;
      if (signal.aborted) throw abortError(signal.reason);
      yield chunk;
    }
  }
  return {
    value: fn(written(), { signal }),
    write: (chunk: unknown, _encoding: string, callback: Callback) => give({ chunk, done: false, callback }),
    final: (callback: Callback) => give({ done: true, callback }),
    destroy(error: unknown, callback: Callback) {
      controller.abort();
      callback(error);
    },
  };
}

/** What a stream that hands everything on to other streams keeps track of. */
class Relay {
  onDrain?: Callback;
  onFinish?: Callback;
  onReadable?: () => void;
  onClose?: Callback | null;

  take(name: "onDrain" | "onFinish" | "onReadable"): void {
    const callback = this[name];
    this[name] = undefined;
    callback?.();
  }

  writeTo(stream: any, head: any): void {
    stream._write = (chunk: unknown, encoding: string, callback: Callback) => {
      if (head.write(chunk, encoding) === false) this.onDrain = callback;
      else callback();
    };
    stream._final = (callback: Callback) => {
      this.onFinish = callback;
      head.end();
    };
    head.on("drain", () => this.take("onDrain"));
  }

  readFrom(stream: any, tail: any): void {
    const read = () => {
      while (true) {
        const chunk = tail.read();
        if (chunk === null) {
          this.onReadable = read;
          return;
        }
        if (!stream.push(chunk)) return;
      }
    };
    stream._read = read;
    tail.on("readable", () => this.take("onReadable"));
    tail.on("end", () => stream.push(null));
  }

  /** `error`: why it can't go on, if so. Ends the streams behind it too. */
  destroyWith(stream: any, others: any[]): void {
    stream._destroy = (error: unknown, callback: Callback) => {
      const done =
        (!stream._readableState.readable || stream._readableState.endEmitted) &&
        (!stream._writableState.writable || stream._writableState.finished);
      if (!error && !done && this.onClose !== null) error = abortError();
      this.onReadable = this.onDrain = this.onFinish = undefined;
      if (this.onClose === null || done) callback(error);
      else {
        this.onClose = callback;
        for (const other of others) destroyStream(other, error);
      }
    };
  }

  /** The streams behind it are done. */
  close(stream: any, error: unknown): void {
    const callback = this.onClose;
    this.onClose = null;
    if (callback) callback(error);
    else if (error) stream.destroy(error);
  }
}

/** One stream that reads from one and writes to another. */
function joinSides({ Readable, Duplex }: StreamClasses, readable: any, writable: any): any {
  if (readable && typeof readable.read !== "function") readable = Readable.wrap(readable);
  const relay = new Relay();
  const reads = canRead(readable);
  const writes = canWrite(writable);
  const stream = new Duplex({
    readableObjectMode: !!readable?.readableObjectMode,
    writableObjectMode: !!writable?.writableObjectMode,
    readable: reads,
    writable: writes,
  });
  if (writes) {
    relay.writeTo(stream, writable);
    writable.on("finish", () => relay.take("onFinish"));
    endOfStream(writable, { readable: false }, (error) => {
      if (error) destroyStream(readable, error);
      relay.close(stream, error);
    });
  }
  if (reads) {
    relay.readFrom(stream, readable);
    endOfStream(readable, { writable: false }, (error) => relay.close(stream, error));
  }
  relay.destroyWith(stream, [writable, readable]);
  return stream;
}

/** stream.compose: writes go to the first of the streams, reads come from the last. */
export function compose(kinds: StreamClasses, given: any[]): any {
  const { Duplex } = kinds;
  if (given.length === 0) {
    throw nodeError(TypeError, "ERR_MISSING_ARGS", 'The "streams" argument must be specified');
  }
  if (given.length === 1) return duplexFrom(kinds, given[0]);
  const streams = given.map((stream, i) =>
    isWebStream(stream) || (typeof stream === "function" && (i === 0 || i === given.length - 1))
      ? duplexFrom(kinds, isTransformStream(stream) ? { readable: stream.readable, writable: stream.writable } : stream)
      : stream,
  );
  streams.forEach((stream, i) => {
    if (!isNodeStream(stream)) return;
    const wrong =
      i < streams.length - 1 && !canRead(stream) ? "readable" : i > 0 && !canWrite(stream) ? "writable" : undefined;
    if (wrong) {
      throw nodeError(
        TypeError,
        "ERR_INVALID_ARG_VALUE",
        `The argument 'streams[${i}]' must be ${wrong}. Received ${received(given[i])}`,
      );
    }
  });

  const relay = new Relay();
  let stream: any;
  const head = streams[0];
  const tail = pipelineImpl(
    { PassThrough: kinds.PassThrough, duplexFrom: (source) => duplexFrom(kinds, source) },
    [...streams],
    (error) => relay.close(stream, error),
  );
  const writable = canWrite(head);
  const readable = canRead(tail);
  stream = new Duplex({
    writableObjectMode: !!head?.writableObjectMode,
    readableObjectMode: !!tail?.readableObjectMode,
    writable,
    readable,
  });
  if (writable) {
    relay.writeTo(stream, head);
    // it has finished when all of it has come through
    endOfStream(tail, () => relay.take("onFinish"));
  }
  if (readable) relay.readFrom(stream, tail);
  relay.destroyWith(stream, [tail]);
  return stream;
}
