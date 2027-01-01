import { afterEach, describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { clearStreamingCallbacks, exec, initShellExec, setStreamingCallbacks } from "../polyfills/child_process";
import { NodepodShell } from "../shell/shell-interpreter";

// What a command line shows, in which order, and what its words expand to.
// The expected values are what bash gives.

function makeShell(files: Record<string, string> = { "a.txt": "one\ntwo\n" }) {
  const volume = new MemoryVolume();
  volume.mkdirSync("/w", { recursive: true });
  for (const [name, text] of Object.entries(files)) volume.writeFileSync("/w/" + name, text);
  const shell = new NodepodShell(volume, { cwd: "/w", env: { PATH: "/bin", HOME: "/home/user" } });
  const shown: string[] = [];
  shell.setOutput((text) => shown.push(text), (text) => shown.push(`!${text}`));
  const read = (name: string) => volume.readFileSync("/w/" + name, "utf8");
  return { shell, volume, shown, read };
}

async function output(line: string, files?: Record<string, string>): Promise<string> {
  const { shell } = makeShell(files);
  return (await shell.exec(line)).stdout;
}

describe("the order of a command line's output", () => {
  it("shows stdout and stderr as they're written", async () => {
    const { shell, shown } = makeShell();
    await shell.exec("echo a; echo b >&2; echo c; ls nofile; echo d");
    expect(shown.join("")).toBe("a\n!b\nc\n!ls: cannot access 'nofile': No such file or directory\nd\n");
  });

  it("shows output once, while the line still runs", async () => {
    const { shell, shown } = makeShell();
    const running = shell.exec("echo first; sleep 0.05; echo second");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown).toEqual(["first\n"]);
    expect((await running).stdout).toBe("first\nsecond\n");
    expect(shown).toEqual(["first\n", "second\n"]);
  });

  it("keeps the order of a loop with 2>&1", async () => {
    const { shell, shown } = makeShell();
    await shell.exec("for i in 1 2; do echo $i; echo e$i >&2; done 2>&1");
    expect(shown.join("")).toBe("1\ne1\n2\ne2\n");
  });

  it("shows what a background job writes", async () => {
    const { shell, shown } = makeShell();
    await shell.exec("echo start; (sleep 0.02; echo job) & wait; echo end");
    expect(shown).toEqual(["start\n", "job\n", "end\n"]);
  });

  it("keeps the output before a background job in the result", async () => {
    expect(await output("echo before; sleep 0.01 & echo after")).toBe("before\nafter\n");
  });

  it("doesn't show what's captured", async () => {
    const { shell, shown, read } = makeShell();
    await shell.exec("x=$(echo hidden; echo seen >&2); echo piped | cat > /dev/null; echo file > out; echo \"[$x]\"");
    expect(shown).toEqual(["!seen\n", "[hidden]\n"]);
    expect(read("out")).toBe("file\n");
  });
});

describe("redirects", () => {
  it("follows destinations from left to right", async () => {
    const { shell, read } = makeShell();
    expect(await shell.exec("{ echo out; echo err >&2; } > both 2>&1")).toMatchObject({ stdout: "", stderr: "" });
    expect(read("both")).toBe("out\nerr\n");
    expect(await shell.exec("{ echo out; echo err >&2; } 2>&1 > one")).toMatchObject({ stdout: "err\n", stderr: "" });
    expect(read("one")).toBe("out\n");
  });

  it("knows >&2, >&file and &>file", async () => {
    const { shell, read } = makeShell();
    expect(await shell.exec("echo warn >&2")).toMatchObject({ stdout: "", stderr: "warn\n" });
    await shell.exec("{ echo out; echo err >&2; } >& first; { echo out; echo err >&2; } &> second");
    expect(read("first")).toBe("out\nerr\n");
    expect(read("second")).toBe("out\nerr\n");
  });

  it("applies to functions and eval", async () => {
    const { shell, read } = makeShell();
    await shell.exec("f() { echo out; echo err >&2; }; f > one 2> two; eval 'echo evaluated' > three");
    expect([read("one"), read("two"), read("three")]).toEqual(["out\n", "err\n", "evaluated\n"]);
  });
});

describe("words", () => {
  it("keeps the line breaks of an assignment", async () => {
    expect(await output('x=$(cat a.txt); echo "$x"; export y="$x"; echo "$y"; echo $x')).toBe("one\ntwo\none\ntwo\none two\n");
    expect(await output('x=$(echo "a  b"); export y=$(echo "c  d"); echo "$x$y"')).toBe("a  bc  d\n");
  });

  it("splits only what an unquoted expansion gives", async () => {
    const show = 'for i in "$@"; do echo "[$i]"; done';
    expect(await output(`x='a b'; set -- "$x"c$x; ${show}`)).toBe("[a bca]\n[b]\n");
    expect(await output(`x=' a '; set -- p$x"q"; ${show}`)).toBe("[p]\n[a]\n[q]\n");
    expect(await output(`x=; set -- $x "$x" $x""; ${show}`)).toBe("[]\n[]\n");
    expect(await output(`set -- "a b" c; set -- p$@s; ${show}`)).toBe("[pa]\n[b]\n[cs]\n");
  });

  it("splits at the characters of IFS", async () => {
    const each = 'for i in $p; do echo "[$i]"; done';
    expect(await output(`IFS=:; p=a:b::c; ${each}`)).toBe("[a]\n[b]\n[]\n[c]\n");
    expect(await output(`IFS=': '; p='a : b  c:'; ${each}`)).toBe("[a]\n[b]\n[c]\n");
    expect(await output(`IFS=; p='a b'; ${each}`)).toBe("[a b]\n");
    expect(await output('a=("x y" z); IFS=,; for i in ${a[@]}; do echo "[$i]"; done')).toBe("[x y]\n[z]\n");
  });

  it("matches files with what isn't quoted", async () => {
    const files = { "a.txt": "", "b.txt": "", "x[1].txt": "" };
    expect(await output(`echo "*".txt *.txt \\*.txt`, files)).toBe("*.txt a.txt b.txt x[1].txt *.txt\n");
    expect(await output(`x='*'; echo $x.txt "$x.txt"`, files)).toBe("a.txt b.txt x[1].txt *.txt\n");
    expect(await output(`echo "x["*`, files)).toBe("x[1].txt\n");
    expect(await output(`echo nofile*.zip 'no'*file`, files)).toBe("nofile*.zip no*file\n");
  });
});

describe("xargs", () => {
  it("reads its options up to the command", async () => {
    expect(await output("printf 'a b c' | xargs -n1 echo -n x")).toBe("x ax bx c");
    expect(await output("printf 'a\\nb\\n' | xargs -I{} echo '<{}>'")).toBe("<a>\n<b>\n");
    expect(await output("printf 'a b c' | xargs --max-args=2 echo")).toBe("a b\nc\n");
    expect(await output("printf '' | xargs -r echo none; printf '' | xargs echo some")).toBe("some\n");
  });
});

describe("exec()", () => {
  afterEach(() => clearStreamingCallbacks());

  it("gives its output to the callback, not to the terminal", async () => {
    initShellExec(new MemoryVolume(), { cwd: "/" });
    let shown = "";
    setStreamingCallbacks({ onStdout: (text) => { shown += text; }, onStderr: (text) => { shown += text; } });
    const result = await new Promise((resolve) => {
      exec("echo out; echo err >&2", (_error: unknown, stdout: unknown, stderr: unknown) => resolve([stdout, stderr]));
    });
    expect(result).toEqual(["out\n", "err\n"]);
    expect(shown).toBe("");
  });

  it("runs commands at the same time", async () => {
    initShellExec(new MemoryVolume(), { cwd: "/" });
    const order: string[] = [];
    const run = (line: string) => new Promise<void>((resolve) => {
      exec(line, (_error: unknown, stdout: unknown) => { order.push(String(stdout)); resolve(); });
    });
    await Promise.all([run("sleep 0.05; echo slow"), run("echo fast")]);
    expect(order).toEqual(["fast\n", "slow\n"]);
  });
});
