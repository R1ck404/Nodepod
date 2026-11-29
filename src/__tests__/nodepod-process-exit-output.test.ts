import { describe, expect, it } from "vitest";
import { NodepodProcess } from "../sdk/nodepod-process";

describe("NodepodProcess exit output merge", () => {
  it("merges buffered stdout from exit when nothing was streamed", () => {
    const proc = new NodepodProcess();
    const chunks: string[] = [];
    proc.on("output", (c) => chunks.push(c));

    proc._mergeExitOutput("hello\nworld\n", "");
    proc._finish(0);

    expect(chunks.join("")).toBe("hello\nworld\n");
    return proc.completion.then((r) => {
      expect(r.stdout).toBe("hello\nworld\n");
      expect(r.exitCode).toBe(0);
    });
  });

  it("only appends stdout tail not already received via streaming", () => {
    const proc = new NodepodProcess();
    proc._pushStdout("hello\n");
    proc._mergeExitOutput("hello\nworld\n", "");
    proc._finish(0);

    return proc.completion.then((r) => {
      expect(r.stdout).toBe("hello\nworld\n");
    });
  });

  it("preserves URL text and streaming chunks exactly", async () => {
    const proc = new NodepodProcess();
    const chunks: string[] = [];
    proc.on("output", (chunk) => chunks.push(chunk));

    proc._pushStdout("Local: http://local");
    proc._pushStdout("host:5173/\n");
    proc._finish(0);

    expect(chunks).toEqual(["Local: http://local", "host:5173/\n"]);
    expect((await proc.completion).stdout).toBe(
      "Local: http://localhost:5173/\n",
    );
  });
});

describe("NodepodProcess stderr without an 'error' listener", () => {
  it("completes when stderr arrives with the exit", async () => {
    const proc = new NodepodProcess();
    proc._mergeExitOutput("", "oops\n");
    proc._finish(1);
    expect(await proc.completion).toEqual({ stdout: "", stderr: "oops\n", exitCode: 1 });
  });

  it("completes when stderr was streamed", async () => {
    const proc = new NodepodProcess();
    proc._pushStderr("one\n");
    proc._mergeExitOutput("", "one\ntwo\n");
    proc._finish(0);
    expect(await proc.completion).toEqual({ stdout: "", stderr: "one\ntwo\n", exitCode: 0 });
  });

  it("still sends stderr to a listener", () => {
    const proc = new NodepodProcess();
    const chunks: string[] = [];
    proc.on("error", (chunk) => chunks.push(chunk));
    proc._pushStderr("one\n");
    proc._mergeExitOutput("", "one\ntwo\n");
    expect(chunks).toEqual(["one\n", "two\n"]);
  });
});
