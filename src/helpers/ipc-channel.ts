// What a process and its fork send each other: send(), disconnect() and the event 'message'.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { TcpServer, TcpSocket } from "../polyfills/net.js";
import { Socket as UdpSocket } from "../polyfills/dgram.js";
import { EventEmitter } from "../polyfills/events.js";
import { Buffer } from "../polyfills/buffer.js";
import { deprecate } from "../polyfills/util.js";
import { deserialize, serialize } from "../polyfills/v8.js";
import { invalidArgType, nodeError, requireObject } from "./argument-errors.js";
import { withName } from "./class-names.js";
import { nextTick } from "./next-tick.js";
import { makeCallError } from "./system-error.js";

export type IpcSerialization = "json" | "advanced";

/** What carries the messages to the other process. */
export interface IpcTransport {
  send(message: unknown): void;
  close(): void;
  /** Whether the process waits for messages. */
  ref(): void;
  unref(): void;
  readonly fd: number;
}

/** Where the messages of the other process go. */
export interface IpcReceiver {
  receive(message: unknown): void;
  /** The other process has closed the channel, or it has ended. */
  end(): void;
}

type Done = (error: Error | null) => void;
type Received = [event: string, message: unknown];

const kPendingMessages = Symbol("kPendingMessages");

class Control extends EventEmitter {
  #transport: IpcTransport;
  #refs = 0;
  #refExplicitlySet = false;
  [kPendingMessages]: Received[] = [];

  constructor(transport: IpcTransport) {
    super();
    this.#transport = transport;
  }

  // These count the listeners on the process. Once the program has asked for
  // one of the states itself, they no longer do anything.
  refCounted(): void {
    if (++this.#refs === 1 && !this.#refExplicitlySet) this.#transport.ref();
  }
  unrefCounted(): void {
    if (--this.#refs === 0 && !this.#refExplicitlySet) {
      this.#transport.unref();
      this.emit("unref");
    }
  }

  ref(): void {
    this.#refExplicitlySet = true;
    this.#transport.ref();
  }
  unref(): void {
    this.#refExplicitlySet = true;
    this.#transport.unref();
  }

  get fd(): number {
    return this.#transport.fd;
  }
}
withName("Control", Control);

const INTERNAL_PREFIX = "NODE_";
const isInternal = (message: any): boolean =>
  message !== null &&
  typeof message === "object" &&
  typeof message.cmd === "string" &&
  message.cmd.length > INTERNAL_PREFIX.length &&
  message.cmd.startsWith(INTERNAL_PREFIX);

/** What a message is on its way: with "advanced", what v8.serialize() makes of it. */
const formats: Record<IpcSerialization, { write(message: unknown): unknown; read(message: unknown): unknown }> = {
  json: { write: (message) => JSON.parse(JSON.stringify(message)), read: (message) => message },
  advanced: {
    write: (message) => new Uint8Array(serialize(message)),
    read: (message) => deserialize(Buffer.from((message as Uint8Array).buffer)),
  },
};

const DEPRECATED = "_channel is deprecated. Use ChildProcess.channel instead.";

/** Gives `target`, a ChildProcess or `process` itself, the methods to send and receive messages. */
export function setupChannel(
  target: any,
  transport: IpcTransport,
  serialization: IpcSerialization,
): IpcReceiver & { control: Control } {
  const control = new Control(transport);
  target.channel = control;
  Object.defineProperty(target, "_channel", {
    get: deprecate(() => target.channel, DEPRECATED, "DEP0129"),
    set: deprecate((value: unknown) => {
      target.channel = value;
    }, DEPRECATED, "DEP0129"),
    configurable: true,
    enumerable: false,
  });
  target._handleQueue = null;
  target._pendingMessage = null;

  target.on("newListener", () => {
    nextTick(() => {
      if (!target.channel || !target.listenerCount("message")) return;
      const messages: Received[] = target.channel[kPendingMessages];
      if (!messages.length) return;
      target.channel[kPendingMessages] = [];
      for (const message of messages) target.emit(...message);
    });
  });

  target.send = function send(message: unknown, handle?: unknown, options?: any, callback?: Done): boolean {
    if (typeof handle === "function") {
      callback = handle as Done;
      handle = undefined;
      options = undefined;
    } else if (typeof options === "function") {
      callback = options;
      options = undefined;
    } else if (options !== undefined) {
      requireObject(options, "options");
    }
    if (this.connected) return this._send(message, handle, { swallowErrors: false, ...options }, callback);
    const error = nodeError(Error, "ERR_IPC_CHANNEL_CLOSED", "Channel closed");
    nextTick(() => {
      if (typeof callback === "function") callback(error);
      else this.emit("error", error);
    });
    return false;
  };

  target._send = function _send(message: unknown, handle?: unknown, options?: any, callback?: Done): boolean {
    if (message === undefined) {
      throw nodeError(TypeError, "ERR_MISSING_ARGS", 'The "message" argument must be specified');
    }
    if (!["string", "object", "number", "boolean"].includes(typeof message)) {
      throw invalidArgType("message", "one of type string, object, number, or boolean", message);
    }
    if (typeof options === "boolean") options = { swallowErrors: options };
    let error: Error | null = null;
    if (handle) {
      if (!(handle instanceof TcpSocket || handle instanceof TcpServer || handle instanceof UdpSocket)) {
        throw nodeError(TypeError, "ERR_INVALID_HANDLE_TYPE", "This handle type cannot be sent");
      }
      // (a connection or server can't move to another worker)
      error = makeCallError("ENOTSUP", "write");
    } else {
      transport.send(formats[serialization].write(message));
    }
    if (typeof callback === "function") nextTick(() => callback!(error));
    else if (error && !options?.swallowErrors) nextTick(() => this.emit("error", error));
    return true;
  };

  // (`connected` is false as soon as either side wants to stop; `channel` is
  // null once it has)
  target.connected = true;

  target.disconnect = function disconnect(): void {
    if (!this.connected) {
      this.emit("error", nodeError(Error, "ERR_IPC_DISCONNECTED", "IPC channel is already disconnected"));
      return;
    }
    this.connected = false;
    this._disconnect();
  };

  target._disconnect = function _disconnect(): void {
    this.channel = null;
    nextTick(() => {
      transport.close();
      target.emit("disconnect");
    });
  };

  const emit = (event: string, message: unknown): void => {
    if (event === "internalMessage" || target.listenerCount("message")) target.emit(event, message);
    else target.channel?.[kPendingMessages].push([event, message]);
  };

  return {
    control,
    receive(data) {
      if (!target.channel) return;
      const message = formats[serialization].read(data);
      nextTick(() => emit(isInternal(message) ? "internalMessage" : "message", message));
    },
    end() {
      if (target.connected) target.disconnect();
    },
  };
}

/** The same for a process that was forked: it waits for messages while it listens to them. */
export function setupParentChannel(process: any, transport: IpcTransport, serialization: IpcSerialization): IpcReceiver {
  const channel = setupChannel(process, transport, serialization);
  const isAboutChannel = (event: string) => event === "message" || event === "disconnect";
  process.on("newListener", (event: string) => {
    if (isAboutChannel(event)) channel.control.refCounted();
  });
  process.on("removeListener", (event: string) => {
    if (isAboutChannel(event)) channel.control.unrefCounted();
  });
  return channel;
}
