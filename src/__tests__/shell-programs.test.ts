import { beforeEach, describe, expect, it } from "vitest";
import { answerGitQuery } from "../helpers/git-queries";
import { MemoryVolume } from "../memory-volume";
import { parseNodeArguments } from "../shell/commands/node-arguments";
import { createPsCommand } from "../shell/commands/ps";
import { builtins } from "../shell/shell-builtins";
import { NodepodShell, RUNS_AT_ONCE } from "../shell/shell-interpreter";
import { findProgram, readsInput } from "../shell/shell-programs";

let volume: MemoryVolume;
const commands = new Set(["git", "npm"]);
const find = (file: string, path = "/usr/local/bin:/bin:/app/node_modules/.bin") => findProgram(volume, commands, file, "/app", path);

beforeEach(() => {
  volume = new MemoryVolume();
  volume.mkdirSync("/app/node_modules/.bin", { recursive: true });
  new NodepodShell(volume, { cwd: "/app" });
});

describe("what a program's name stands for", () => {
  it("knows what is built in, by name and by path", () => {
    expect(find("node")).toEqual({ kind: "node" });
    expect(find("/usr/local/bin/node")).toEqual({ kind: "node" });
    expect(find("git")).toEqual({ kind: "shell", file: "git", args: [] });
    expect(find("/bin/ls")).toEqual({ kind: "shell", file: "/bin/ls", args: [] });
  });

  it("doesn't find what only a shell has, or nobody", () => {
    expect(find("cd")).toBe("ENOENT");
    expect(find("export")).toBe("ENOENT");
    expect(find("no-such-program")).toBe("ENOENT");
    expect(find("./no-such-file")).toBe("ENOENT");
    expect(find("/app")).toBe("EACCES");
  });

  it("looks in the directories of PATH", () => {
    volume.writeFileSync("/app/tool.js", "");
    volume.writeFileSync("/app/node_modules/.bin/tool", '#!/bin/sh\nnode "/app/tool.js" "$@"\n');
    expect(find("tool")).toEqual({ kind: "script", path: "/app/tool.js" });
    expect(find("tool", "/bin")).toBe("ENOENT");
  });

  it("reads the first line of a file", () => {
    const write = (content: string | Uint8Array) => volume.writeFileSync("/app/it", content as string);
    write("#!/usr/bin/env -S node --no-warnings\n");
    expect(find("./it")).toEqual({ kind: "script", path: "/app/it" });
    write("#!/bin/bash\necho hi\n");
    expect(find("./it")).toEqual({ kind: "shell", file: "sh", args: ["/app/it"] });
    write("#!/usr/bin/env python3\n");
    expect(find("./it")).toBe("ENOENT");
    write(Uint8Array.of(0x7f, 0x45, 0x4c, 0x46, 2));
    expect(find("./it")).toBe("ENOEXEC");
  });

  it("recognises a copy of node, and runs npm by its file", () => {
    volume.writeFileSync("/app/my-node", volume.readFileSync("/usr/local/bin/node"));
    expect(find("./my-node")).toEqual({ kind: "node" });
    volume.writeFileSync("/app/my-sh", volume.readFileSync("/bin/sh"));
    expect(find("./my-sh")).toEqual({ kind: "shell", file: "sh", args: [] });
    expect(find("/usr/local/lib/node_modules/npm/bin/npm-cli.js")).toMatchObject({ kind: "script" });
  });
});

describe("which commands read their input", () => {
  it.each([
    ["cat", true], ["cat a.txt", false], ["cat -", true], ["cat a.txt -", true],
    ["grep x", true], ["grep x a.txt", false], ["grep -e x", true], ["grep -e x a.txt", false], ["grep -rn x", false],
    ["head -n 3", true], ["head -n 3 a.txt", false], ["sed s/a/b/", true], ["sed -n p a.txt", false],
    ["tr a b", true], ["tee out.txt", true], ["xargs echo", true], ["ls", false], ["echo -n hi", false], ["/bin/cat", true],
    ["wc --help", false], ["cat -- a.txt", false],
  ])("%s: %s", (line, expected) => {
    expect(readsInput(line.split(" "))).toBe(expected);
  });
});

describe("the command line of node", () => {
  const parse = (line: string) => parseNodeArguments(line.split(" "));

  it("tells node's own options from those of the program", () => {
    expect(parse("--no-warnings --conditions dev app.js --flag -e")).toMatchObject({
      file: "app.js", args: ["--flag", "-e"], execArgv: ["--no-warnings", "--conditions", "dev"],
    });
    expect(parse("-r ./setup.js app.js")).toMatchObject({ file: "app.js", args: [], execArgv: [] });
    expect(parse("-- app.js --version")).toMatchObject({ file: "app.js", args: ["--version"] });
  });

  it("finds code, and whether to print what it gives", () => {
    expect(parse("-e a b c")).toMatchObject({ code: "a", args: ["b", "c"], prints: false });
    expect(parse("-p a")).toMatchObject({ code: "a", prints: true });
    expect(parse("-pe a")).toMatchObject({ code: "a", prints: true });
    expect(parse("-p -e a")).toMatchObject({ code: "a", prints: true });
    expect(parse("--eval=a")).toMatchObject({ code: "a", prints: false });
  });

  it("knows what isn't running a program", () => {
    expect(parse("--version").mode).toBe("version");
    expect(parse("-h").mode).toBe("help");
    expect(parse("--check app.js")).toMatchObject({ mode: "check", file: "app.js" });
    expect(parse("--test --test-reporter spec a.js b.js")).toMatchObject({ mode: "test", testFiles: ["a.js", "b.js"] });
    expect(parse("-").file).toBe(undefined);
  });
});

describe("ps", () => {
  const programs = [
    { pid: 100, parentPid: 1, command: "sh -c npm run dev", startedAt: Date.now() - 65_000 },
    { pid: 1000, parentPid: 100, command: "/usr/local/bin/node server.js", startedAt: Date.now() },
  ];
  const ps = async (...args: string[]) => createPsCommand(() => programs).execute(args, {} as any);

  it("shows the columns that are asked for", async () => {
    expect((await ps("-o", "pid=,ppid=")).stdout).toBe(" 100   1\n1000 100\n");
    expect((await ps("-A", "-o", "ppid,pid,comm")).stdout).toBe("PPID  PID COMMAND\n   1  100 sh\n 100 1000 node\n");
    expect((await ps("-eo", "etime=", "-p", "100")).stdout).toBe("01:05\n");
  });

  it("finds children and processes by number", async () => {
    expect((await ps("-o", "pid", "--no-headers", "--ppid", "100")).stdout).toBe("1000\n");
    const none = await ps("-p", "7");
    expect(none).toMatchObject({ stdout: "PID TTY TIME CMD\n", exitCode: 1 });
  });

  it("says which column it doesn't know", async () => {
    expect(await ps("-o", "nope")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('"nope"') });
  });

  it("has the usual ways to show everything", async () => {
    expect((await ps("aux")).stdout).toMatch(/^USER +PID +%CPU/);
    expect((await ps("-ef")).stdout).toMatch(/^USER +PID +PPID .*\n.*sh -c npm run dev\n/);
  });
});

describe("id", () => {
  it("gives the numbers and names of the user", async () => {
    const shell = new NodepodShell(volume, { cwd: "/app" });
    expect((await shell.exec("id -u; id -g; id -un")).stdout).toBe("1000\n1000\nuser\n");
    expect((await shell.exec("id")).stdout).toMatch(/^uid=1000\(user\)/);
  });
});

describe("commands that a waiting process runs itself", () => {
  const run = (...words: string[]) => new NodepodShell(volume, { cwd: "/app" }).runNow(words, "/app", {});

  it("are done when they return", () => {
    volume.writeFileSync("/app/a.txt", "one\ntwo\n");
    const lines = [
      "[ 1 = 1 ]", "basename /a/b", "cat a.txt", "chmod +x a.txt", "cp a.txt e.txt", "rm e.txt", "ls -l", "dirname /a/b", "echo hi", "false", "head a.txt",
      "hostname", "id", "mkdir dir", "touch b.txt", "mv b.txt c.txt", "printf x", "pwd", "readlink a.txt", "realpath a.txt",
      "rmdir dir", "stat a.txt", "tail a.txt", "test 1", "true", "uname", "wc a.txt", "which ls", "whoami",
    ].map((line) => line.split(" "));
    expect(lines.map(([name]) => name).sort()).toEqual([...RUNS_AT_ONCE].sort());
    for (const words of lines) {
      expect(run(...words), words.join(" ")).toMatchObject({ exitCode: expect.any(Number), stdout: expect.any(String) });
    }
    expect(run("cat", "a.txt")).toMatchObject({ stdout: "one\ntwo\n", exitCode: 0 });
    // (not in columns, as it isn't for a terminal)
    expect(run("ls")).toMatchObject({ stdout: "a.txt\nc.txt\nnode_modules\n" });
    expect(run("command", "-v", "no-such-program")).toMatchObject({ stdout: "", exitCode: 1 });
    expect(volume.existsSync("/app/e.txt")).toBe(false);
    expect(volume.statSync("/app/a.txt").mode & 0o777).toBe(0o755);
  });

  it("do the same as with pauses, also for a lot of files", async () => {
    volume.mkdirSync("/app/many/more", { recursive: true });
    for (let i = 0; i < 300; i++) volume.writeFileSync(`/app/many/more/${i}.txt`, String(i));
    const shell = new NodepodShell(volume, { cwd: "/app" });
    expect(run("cp", "-r", "many", "one")).toMatchObject({ exitCode: 0 });
    expect(await shell.exec("cp -r many two")).toMatchObject({ exitCode: 0 });
    const [one, two] = [run("ls", "-R", "one")!.stdout, (await shell.exec("ls -R two | cat")).stdout];
    expect(one.split("\n")).toHaveLength(305);
    expect(one.replaceAll("one", "two")).toBe(two);
    expect(run("rm", "-r", "one")).toMatchObject({ exitCode: 0 });
    expect(await shell.exec("rm -r two")).toMatchObject({ exitCode: 0 });
    expect(volume.readdirSync("/app").filter((name) => name === "one" || name === "two")).toEqual([]);
  });

  it("stop at a pause if they are cancelled", async () => {
    for (let i = 0; i < 300; i++) volume.writeFileSync(`/app/${i}.txt`, "");
    const stop = new AbortController();
    const context = { volume, cwd: "/app", env: {}, signal: stop.signal, stdoutCaptured: true } as any;
    const result = builtins.get("ls")!([], context);
    stop.abort();
    expect(await result).toMatchObject({ exitCode: 130, stdout: "", stderr: expect.stringContaining("cancelled") });
  });

  it("aren't those that wait for something", () => {
    for (const line of ["cat", "find .", "sleep 1", "npm test", "node a.js", "grep one a.txt", "sh a.sh"]) expect(run(...line.split(" ")), line).toBe(null);
  });
});

describe("git questions that are answered without git", () => {
  const ask = (line: string, cwd = "/repo/src") => answerGitQuery(volume, cwd, line.split(" "))?.stdout ?? null;
  const commit = "0123456789abcdef0123456789abcdef01234567";

  it("come from the files of the repository", () => {
    expect(ask("rev-parse --show-toplevel")).toBe(null);
    volume.mkdirSync("/repo/.git/refs/heads", { recursive: true });
    volume.mkdirSync("/repo/src", { recursive: true });
    volume.writeFileSync("/repo/.git/HEAD", "ref: refs/heads/main\n");
    volume.writeFileSync("/repo/.git/config", '[user]\n\tname = Some One\n[remote "origin"]\n\turl = https://example.com/a.git\n');
    expect(ask("rev-parse --show-toplevel")).toBe("/repo\n");
    expect(ask("branch --show-current")).toBe("main\n");
    // (before the first commit it is up to git)
    expect(ask("rev-parse HEAD")).toBe(null);
    volume.writeFileSync("/repo/.git/refs/heads/main", `${commit}\n`);
    expect(ask("rev-parse HEAD")).toBe(`${commit}\n`);
    expect(ask("rev-parse --short HEAD")).toBe("0123456\n");
    expect(ask("rev-parse --abbrev-ref HEAD")).toBe("main\n");
    expect(ask("config --get remote.origin.url")).toBe("https://example.com/a.git\n");
    expect(ask("config user.name")).toBe("Some One\n");
    expect(ask("config user.email")).toBe(null);
    expect(ask("status")).toBe(null);
  });
});
