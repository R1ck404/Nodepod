import { describe, expect, it, vi } from "vitest";
import { setupChannel, type IpcSerialization } from "../helpers/ipc-channel";
import { Buffer } from "../polyfills/buffer";
import { EventEmitter } from "../polyfills/events";

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

/** One end of a channel, and what it has sent. */
function open(serialization: IpcSerialization = "json") {
  const sent: any[] = [];
  const transport = { send: (message: unknown) => sent.push(message), close: vi.fn(), ref() {}, unref() {}, fd: 3 };
  const target: any = new EventEmitter();
  const channel = setupChannel(target, transport, serialization);
  return { target, sent, transport, channel };
}

describe("messages between a process and its fork", () => {
  it("applies JSON semantics to callbacks, dates, buffers and undefined properties", () => {
    const { target, sent } = open();
    target.send({ callback: () => null, date: new Date(123), bytes: Buffer.from([1, 2]), absent: undefined, list: [undefined, () => null, NaN] });
    expect(sent).toEqual([{
      date: "1970-01-01T00:00:00.123Z", bytes: { type: "Buffer", data: [1, 2] },
      list: [null, null, null],
    }]);
  });

  it("rejects JSON cycles and big integers before transport", () => {
    const { target, sent } = open();
    const cycle: any = {};
    cycle.self = cycle;
    expect(() => target.send(cycle)).toThrow(TypeError);
    expect(() => target.send({ value: 1n })).toThrow(TypeError);
    expect(sent).toEqual([]);
  });

  it("keeps what JSON can't hold with advanced serialization", async () => {
    const sender = open("advanced");
    const receiver = open("advanced");
    const input: any = { values: new Map([["answer", 1n]]), bytes: Buffer.from("abc"), plain: new Uint8Array([1]) };
    input.self = input;
    sender.target.send(input);
    const received = new Promise<any>((resolve) => receiver.target.on("message", resolve));
    receiver.channel.receive(sender.sent[0]);
    const output = await received;
    expect(output.values).toEqual(input.values);
    expect(output.self).toBe(output);
    expect(Buffer.isBuffer(output.bytes) && output.bytes.toString()).toBe("abc");
    expect(Buffer.isBuffer(output.plain)).toBe(false);
    expect(output.plain).toEqual(new Uint8Array([1]));
  });

  it("rejects what can't be a message", () => {
    const { target } = open();
    expect(() => target.send()).toThrow(expect.objectContaining({ code: "ERR_MISSING_ARGS" }));
    for (const value of [() => 1, Symbol("message"), 1n]) {
      expect(() => target.send(value)).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
    }
  });

  it("keeps messages until someone listens", async () => {
    const { target, channel } = open();
    channel.receive("early");
    await nextTurn();
    const received: unknown[] = [];
    target.on("message", (message: unknown) => received.push(message));
    channel.receive("late");
    await nextTurn();
    expect(received).toEqual(["early", "late"]);
  });

  it("closes once, whoever does it", async () => {
    const { target, channel, transport } = open();
    const events: string[] = [];
    target.on("disconnect", () => events.push("disconnect"));
    target.on("error", (error: any) => events.push(error.code));
    target.disconnect();
    expect(target.connected).toBe(false);
    channel.end();
    await nextTurn();
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["disconnect"]);
    expect(target.send("more")).toBe(false);
    target.disconnect();
    await nextTurn();
    expect(events).toEqual(["disconnect", "ERR_IPC_DISCONNECTED", "ERR_IPC_CHANNEL_CLOSED"]);
  });
});
