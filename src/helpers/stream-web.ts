// toWeb and fromWeb: a Node stream as a web stream, and the other way round.
// Follows Node's lib/internal/webstreams/adapters.js.

import { Buffer } from "../polyfills/buffer.js";
import { invalidArgType } from "./argument-errors.js";
import { abortError, canRead, canWrite, destroyStream, isNodeStream, isReadableStream, isWritableStream } from "./stream-checks.js";
import { endOfStream, prematureClose } from "./stream-finished.js";

type Callback = (error?: Error | null) => void;
type StreamClass = new (options?: object) => any;

const nothing = () => {};

/** What `stream/web` has, as far as the browser has it. */
export function webStreamClasses(): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  for (const name of [
    "ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamBYOBReader", "ReadableStreamBYOBRequest",
    "ReadableByteStreamController", "ReadableStreamDefaultController", "TransformStream",
    "TransformStreamDefaultController", "WritableStream", "WritableStreamDefaultController",
    "WritableStreamDefaultWriter", "ByteLengthQueuingStrategy", "CountQueuingStrategy", "TextEncoderStream",
    "TextDecoderStream", "CompressionStream", "DecompressionStream",
  ]) {
    const value = (globalThis as unknown as Record<string, unknown>)[name];
    if (value) found[name] = value;
  }
  return found;
}

/** Calls `callback` when the stream is done: with what a web stream says is wrong. */
function whenDone(stream: any, callback: (error?: Error | null) => void): void {
  const cleanup = endOfStream(stream, null, (error) => {
    cleanup();
    // (a stream that fails again after that)
    stream.on("error", nothing);
    callback((error as { code?: string } | null)?.code === "ERR_STREAM_PREMATURE_CLOSE" ? abortError(error) : error);
  });
}

export function readableToWeb(stream: any, options?: { strategy?: QueuingStrategy }): ReadableStream<any> {
  if (!stream?._readableState) throw invalidArgType("streamReadable", "an instance of stream.Readable", stream);
  if (!canRead(stream)) {
    const closed = new ReadableStream();
    void closed.cancel();
    return closed;
  }

  const objectMode: boolean = stream.readableObjectMode;
  const highWaterMark: number = stream.readableHighWaterMark;
  const strategy = options?.strategy ??
    (objectMode ? new CountQueuingStrategy({ highWaterMark }) : new ByteLengthQueuingStrategy({ highWaterMark }));
  let controller!: ReadableStreamDefaultController<unknown>;
  let cancelled = false;

  stream.pause();
  whenDone(stream, (error) => {
    if (error) controller.error(error);
    else if (!cancelled) controller.close();
  });
  stream.on("data", (chunk: unknown) => {
    controller.enqueue(!objectMode && chunk instanceof Uint8Array ? new Uint8Array(chunk) : chunk);
    if (controller.desiredSize! <= 0) stream.pause();
  });

  return new ReadableStream(
    {
      start(given) {
        controller = given;
      },
      pull() {
        stream.resume();
      },
      cancel(reason) {
        cancelled = true;
        destroyStream(stream, reason);
      },
    },
    strategy,
  );
}

export function readableFromWeb(Readable: StreamClass, webStream: ReadableStream, options?: object): any {
  if (!isReadableStream(webStream)) {
    throw invalidArgType("readableStream", "an instance of ReadableStream", webStream);
  }
  const reader = webStream.getReader();
  let closed = false;
  const stream = new Readable({
    ...options,
    read() {
      reader.read().then(
        ({ done, value }) => stream.push(done ? null : value),
        (error) => destroyStream(stream, error),
      );
    },
    destroy(error: Error | null, callback: Callback) {
      const done = () => callback(error);
      if (closed) done();
      else reader.cancel(error).then(done, done);
    },
  });
  reader.closed.then(
    () => (closed = true),
    (error) => {
      closed = true;
      destroyStream(stream, error);
    },
  );
  return stream;
}

interface Waiting {
  promise: Promise<void>;
  resolve(): void;
  reject(reason: unknown): void;
}

function waiting(): Waiting {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function writableToWeb(stream: any): WritableStream<any> {
  if (!isNodeStream(stream) || typeof stream.write !== "function") {
    throw invalidArgType("streamWritable", "an instance of stream.Writable", stream);
  }
  if (!canWrite(stream)) {
    const closed = new WritableStream();
    void closed.close();
    return closed;
  }

  const highWaterMark: number = stream.writableHighWaterMark;
  let controller!: WritableStreamDefaultController;
  // a write that waits for 'drain', and a close() that waits for the end
  let full: Waiting | undefined;
  let closing: Waiting | undefined;

  whenDone(stream, (error) => {
    if (error) {
      full?.reject(error);
      closing?.reject(error);
      controller.error(error);
    } else if (closing) closing.resolve();
    else controller.error(abortError());
  });
  stream.on("drain", () => full?.resolve());

  return new WritableStream(
    {
      start(given) {
        controller = given;
      },
      async write(chunk) {
        if (stream.write(chunk) !== false) return;
        full = waiting();
        try {
          await full.promise;
        } finally {
          full = undefined;
        }
      },
      abort(reason) {
        destroyStream(stream, reason);
      },
      async close() {
        if (stream.writableEnded) return;
        closing = waiting();
        stream.end();
        await closing.promise;
      },
    },
    stream.writableObjectMode ? new CountQueuingStrategy({ highWaterMark }) : { highWaterMark },
  );
}

export function writableFromWeb(
  Writable: StreamClass,
  webStream: WritableStream,
  options?: { decodeStrings?: boolean; objectMode?: boolean },
): any {
  if (!isWritableStream(webStream)) {
    throw invalidArgType("writableStream", "an instance of WritableStream", webStream);
  }
  const writer = webStream.getWriter();
  let closed = false;
  const stream = new Writable({
    ...options,
    write(chunk: any, _encoding: string, callback: Callback) {
      // (not a Buffer: what reads the web stream may not know it)
      const plain = Buffer.isBuffer(chunk) ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : chunk;
      writer.ready.then(() => writer.write(options?.objectMode ? chunk : plain)).then(() => callback(), callback);
    },
    final(callback: Callback) {
      writer.close().then(() => callback(), callback);
    },
    destroy(error: Error | null, callback: Callback) {
      const done = () => callback(error);
      if (closed) done();
      else if (error) writer.abort(error).then(done, done);
      else writer.close().then(done, done);
    },
  });
  writer.closed.then(
    () => {
      closed = true;
      if (!stream.writableEnded) destroyStream(stream, prematureClose());
    },
    (error) => {
      closed = true;
      destroyStream(stream, error);
    },
  );
  return stream;
}
