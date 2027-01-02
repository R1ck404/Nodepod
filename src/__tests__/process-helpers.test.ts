import { describe, expect, it, vi } from "vitest";
import { bytesToText, shownText, textToBytes, TextPieces } from "../helpers/byte-text";
import { InputQueue } from "../helpers/input-queue";
import { firstChildPid, PidRange } from "../helpers/process-ids";
import { endsProcess, requireSignalName, signalExitCode, signalName, signalPrograms } from "../helpers/signals";

describe("bytes as text", () => {
  it("gives back every byte, whether it is text or not", () => {
    const all = Uint8Array.from({ length: 512 }, (_, i) => i & 255);
    expect(textToBytes(bytesToText(all))).toEqual(all);
    for (const text of ["", "plain", "\ufeffé€😀", "a\u0000b"]) {
      const bytes = new TextEncoder().encode(text);
      expect(bytesToText(bytes)).toBe(text);
      expect(textToBytes(text)).toEqual(bytes);
    }
  });

  it("keeps what looks like a character but isn't", () => {
    // too long, half of a pair, past the last one, and a character that ends too early
    for (const bytes of [[0xc0, 0x80], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xf0, 0x9f, 0x98]]) {
      expect([...textToBytes(bytesToText(Uint8Array.from(bytes)))]).toEqual(bytes);
    }
  });

  it("joins a character that comes in pieces", () => {
    const bytes = new TextEncoder().encode("a😀b");
    const cut = bytes.slice(0, 3);
    expect(textToBytes(bytesToText(cut) + bytesToText(bytes.slice(3)))).toEqual(bytes);
    const pieces = new TextPieces();
    expect([...bytes].map((byte) => pieces.next(bytesToText(Uint8Array.of(byte)))).join("")).toBe("a😀b");
  });

  it("shows U+FFFD for what isn't text", () => {
    expect(shownText(bytesToText(Uint8Array.of(0x61, 0xff, 0x62)))).toBe("a\ufffdb");
    expect(shownText("plain")).toBe("plain");
  });
});

describe("input that waits for a reader", () => {
  it("gives lines, pieces and the rest", async () => {
    const queue = new InputQueue();
    queue.push("one\ntwo\nth");
    queue.push("ree\nlast");
    expect(await queue.readLine()).toBe("one\n");
    expect(await queue.read()).toBe("two\nth");
    expect(await queue.readLine()).toBe("ree\n");
    queue.end();
    queue.push("too late");
    expect(await queue.readAll()).toBe("last");
    expect(await queue.readLine()).toBe(null);
    expect(await queue.read()).toBe(null);
  });

  it("waits until there is some", async () => {
    const queue = new InputQueue();
    const line = queue.readLine();
    queue.push("a");
    queue.push("b\n");
    expect(await line).toBe("ab\n");
  });

  it("stops waiting when it is told to, and loses nothing", async () => {
    const queue = new InputQueue();
    const stop = new AbortController();
    const first = queue.read(stop.signal);
    stop.abort();
    expect(await first).toBe(null);
    queue.push("later");
    expect(await queue.read()).toBe("later");
  });

  it("drops the oldest input past its limit", async () => {
    const queue = new InputQueue(6);
    for (const text of ["abc", "def", "gh"]) queue.push(text);
    expect(queue.take()).toEqual(["def", "gh"]);
    queue.push("123456789");
    expect(queue.take()).toEqual(["456789"]);
  });
});

describe("numbers of processes", () => {
  it("hands out free ones, and begins again", () => {
    const range = new PidRange(firstChildPid(0), 3);
    const used = new Set([1001]);
    const taken = [1, 2, 3, 4].map(() => range.take((pid) => used.has(pid)));
    expect(taken).toEqual([1000, 1002, 1000, 1002]);
  });
});

describe("signals", () => {
  it("knows them by name and number", () => {
    expect(requireSignalName("sigterm")).toBe("SIGTERM");
    expect(requireSignalName(9)).toBe("SIGKILL");
    expect(signalName(15)).toBe("SIGTERM");
    expect(signalName(99)).toBe(null);
    expect(signalExitCode("SIGINT")).toBe(130);
    for (const wrong of ["SIGNOT", 99, 0, {}]) {
      expect(() => requireSignalName(wrong)).toThrow(expect.objectContaining({ code: "ERR_UNKNOWN_SIGNAL" }));
    }
  });

  it("end a process, apart from some", () => {
    expect(["SIGTERM", "SIGHUP", "SIGUSR2"].map(endsProcess)).toEqual([true, true, true]);
    expect(["SIGCHLD", "SIGWINCH", "SIGCONT"].map(endsProcess)).toEqual([false, false, false]);
  });

  it("go to the programs that a shell waits for", async () => {
    const end = vi.fn();
    const program = (signal: string | null) => ({
      kill: vi.fn(),
      ended: Promise.resolve({ exitCode: 0, signal }),
    });
    const listens = program(null);
    signalPrograms(new Set([listens as any]), "SIGINT", end);
    expect(listens.kill).toHaveBeenCalledWith("SIGINT");
    await listens.ended;
    expect(end).not.toHaveBeenCalled();

    const dies = program("SIGINT");
    signalPrograms(new Set([dies as any]), "SIGINT", end);
    await dies.ended;
    await Promise.resolve();
    expect(end).toHaveBeenCalledWith("SIGINT");
  });

  it("end a shell without programs, and always with SIGKILL", () => {
    const end = vi.fn();
    signalPrograms(new Set(), "SIGWINCH", end);
    expect(end).not.toHaveBeenCalled();
    signalPrograms(new Set(), "SIGTERM", end);
    const program = { kill: vi.fn() };
    signalPrograms(new Set([program as any]), "SIGKILL", end);
    expect(end.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(program.kill).not.toHaveBeenCalled();
  });
});
