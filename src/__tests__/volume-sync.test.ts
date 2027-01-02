import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ProcessManager } from "../threading/process-manager";
import { VFSBridge } from "../threading/vfs-bridge";
import { VolumeSync } from "../threading/volume-sync";
import { createLazyFsClient } from "../threading/lazy-fs-client";
import { SyncChannelController } from "../threading/sync-channel";
import { OpenFiles } from "../helpers/open-files";
import { createBrowserHost, resetRuntimeHost, setRuntimeHost } from "../host";

// Processes as the main thread has them, with their files here: what one says
// to the other waits until it's delivered.
class Process {
  static last: Process;
  volume!: MemoryVolume;
  sync!: VolumeSync;
  files!: OpenFiles;
  toMain: unknown[] = [];
  fromMain: any[] = [];
  #listeners: Array<(event: MessageEvent) => void> = [];

  constructor() {
    Process.last = this;
  }

  // what the main thread does with its worker
  postMessage(message: any): void {
    this.fromMain.push(message.type === "init" ? message : structuredClone(message));
  }
  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (type === "message") this.#listeners.push(listener);
  }
  terminate(): void {}

  start(): this {
    const { snapshot } = this.fromMain.find(({ type }) => type === "init");
    this.fromMain = [];
    this.volume = MemoryVolume.fromBinarySnapshot(snapshot);
    if (snapshot.lazyDirNames) {
      // (it waits for the answer, and everything from before comes first)
      const ask = createLazyFsClient((request) => {
        this.toMain.push({ type: "vfs-pull", request });
        this.deliverToMain(Infinity);
      });
      this.volume.setMissHandler(ask, snapshot.lazyDirNames);
    }
    this.sync = new VolumeSync(this.volume, (message) => this.toMain.push(message));
    this.files = new OpenFiles(this.volume);
    return this;
  }

  deliverToMain(count: number): void {
    for (const data of this.toMain.splice(0, count)) {
      for (const listener of this.#listeners) listener({ data } as MessageEvent);
    }
  }

  deliver(count: number): void {
    for (const message of this.fromMain.splice(0, count)) {
      if (message.type === "vfs-sync") this.sync.receive(message);
      if (message.type === "vfs-seen") this.sync.confirm(message.seen);
      if (message.type === "vfs-wanted") this.sync.tellAll(message.path);
    }
  }

  append(path: string, text: string): void {
    const fd = this.files.open(path, 0o2001 | 0o100, 0o666);
    this.files.write(fd, new TextEncoder().encode(text), null);
    this.files.close(fd);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  resetRuntimeHost();
  setRuntimeHost({ ...createBrowserHost(), createWorker: () => new Process() as any });
});
afterEach(() => {
  resetRuntimeHost();
  vi.useRealTimers();
});

function setUp({ isLean = true, count = 2 } = {}) {
  const main = new MemoryVolume();
  main.mkdirSync("/w/d", { recursive: true });
  main.writeFileSync("/w/f", "f");
  const manager = new ProcessManager(main);
  const bridge = new VFSBridge(main);
  manager.setVFSBridge(bridge);
  bridge.setBroadcaster((change, excludePid) => manager.broadcastVFSChange(change, excludePid));
  bridge.watch();
  if (isLean) manager.setSyncBuffer(new SyncChannelController().buffer);
  else manager.setSpawnSnapshotMode("full");
  const processes = Array.from({ length: count }, () => {
    manager.spawn({ command: "node", args: [], cwd: "/w", env: {} });
    return Process.last;
  });
  for (const process of processes) process.start();
  const deliver = () => {
    for (const { volume } of processes) volume.settleWrites();
    for (let round = 0; processes.some(({ toMain, fromMain }) => toMain.length + fromMain.length > 0); round++) {
      if (round === 20) return false;
      for (const process of processes) {
        process.deliverToMain(Infinity);
        process.deliver(Infinity);
      }
    }
    return true;
  };
  return { main, manager, processes, deliver };
}

function list(volume: MemoryVolume, directory = "/w"): string[] {
  return volume.readdirSync(directory).sort().flatMap((name) => {
    const path = `${directory}/${name}`;
    const stat = volume.lstatSync(path);
    if (stat.isSymbolicLink()) return [`${path} -> ${volume.readlinkSync(path)}`];
    const entry = `${path} ${(stat.mode & 0o777).toString(8)}`;
    if (stat.isDirectory()) return [entry, ...list(volume, path)];
    return [`${entry} ${stat.mtimeMs} ${volume.readFileSync(path, "utf8")}`];
  });
}

const codeOf = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

it("only one process gets to make a lock, a directory or a new file", () => {
  const { main, processes: [one, other], deliver } = setUp();
  one.volume.mkdirSync("/w/lock");
  expect(codeOf(() => other.volume.mkdirSync("/w/lock"))).toBe("EEXIST");
  const openNew = (process: Process): void => process.files.close(process.files.open("/w/pid", 0o301, 0o666));
  openNew(other);
  expect(codeOf(() => openNew(one))).toBe("EEXIST");
  deliver();
  one.volume.removeTreeSync("/w/lock");
  other.volume.unlinkSync("/w/pid");
  deliver();
  other.volume.mkdirSync("/w/lock");
  openNew(one);
  deliver();
  for (const volume of [main, one.volume, other.volume]) expect(volume.readdirSync("/w").sort()).toEqual(["d", "f", "lock", "pid"]);
});

describe.each([["gets files when it needs them", true], ["has all files", false]])("a process that %s", (_name, isLean) => {
  it("sees the links that another made, as links", () => {
    const { main, processes: [one, other], deliver } = setUp({ isLean });
    one.volume.symlinkSync("d", "/w/to-d");
    one.volume.writeFileSync("/w/to-d/a", "through it");
    one.volume.symlinkSync("nowhere", "/w/broken");
    deliver();
    for (const volume of [main, other.volume]) {
      expect(volume.readlinkSync("/w/to-d")).toBe("d");
      expect(volume.readFileSync("/w/d/a", "utf8")).toBe("through it");
      expect(volume.readlinkSync("/w/broken")).toBe("nowhere");
    }
    other.volume.linkSync("/w/f", "/w/same");
    deliver();
    one.volume.writeFileSync("/w/same", "both");
    one.volume.renameSync("/w/same", "/w/d/same");
    deliver();
    for (const volume of [main, other.volume]) {
      expect(volume.readFileSync("/w/f", "utf8")).toBe("both");
      expect(volume.lstatSync("/w/d/same")).toMatchObject({ nlink: 2, ino: volume.lstatSync("/w/f").ino });
    }
  });

  it("adds to a file where another has added to it", () => {
    const { main, processes: [one, other], deliver } = setUp({ isLean });
    for (let line = 1; line <= 3; line++) {
      one.append("/w/log", `one ${line}\n`);
      other.append("/w/log", `other ${line}\n`);
      one.volume.settleWrites();
      other.volume.settleWrites();
      if (line === 2) one.deliverToMain(1);
    }
    deliver();
    const lines = main.readFileSync("/w/log", "utf8");
    expect(lines.trimEnd().split("\n").sort()).toEqual(["one 1", "one 2", "one 3", "other 1", "other 2", "other 3"]);
    for (const { volume } of [one, other]) expect(volume.readFileSync("/w/log", "utf8")).toBe(lines);
  });

  it("leaves what another wrote at the same time elsewhere in the file", () => {
    const { main, processes: [one, other], deliver } = setUp({ isLean });
    one.volume.writeFileSync("/w/f", "--------");
    deliver();
    for (const [process, text, at] of [[one, "11", 0], [other, "22", 4]] as const) {
      const fd = process.files.open("/w/f", 2, 0o666);
      process.files.write(fd, new TextEncoder().encode(text), at);
      process.files.close(fd);
    }
    deliver();
    for (const volume of [main, one.volume, other.volume]) expect(volume.readFileSync("/w/f", "utf8")).toBe("11--22--");
  });

  it("sees the modes and times that another set", () => {
    const { main, processes: [one, other], deliver } = setUp({ isLean });
    one.volume.chmodSync("/w/f", 0o755);
    other.volume.writeFileSync("/w/d/a", "a");
    deliver();
    other.volume.utimesSync("/w/f", 7, 7);
    deliver();
    for (const volume of [main, one.volume, other.volume]) {
      expect(volume.statSync("/w/f")).toMatchObject({ mtimeMs: 7000 });
      expect(volume.statSync("/w/f").mode & 0o777).toBe(0o755);
    }
  });

  it("sees what was removed and moved", () => {
    const { main, processes: [one, other], deliver } = setUp({ isLean });
    one.volume.mkdirSync("/w/d/in");
    one.volume.writeFileSync("/w/d/in/a", "a");
    deliver();
    expect(codeOf(() => other.volume.renameSync("/w/d/in", "/w/d", { exact: true }))).toBe("ENOTEMPTY");
    other.volume.renameSync("/w/d", "/w/moved");
    deliver();
    for (const volume of [main, one.volume]) {
      expect(list(volume).map((line) => line.split(" ")[0])).toEqual(["/w/f", "/w/moved", "/w/moved/in", "/w/moved/in/a"]);
    }
    one.volume.removeTreeSync("/w/moved");
    deliver();
    for (const volume of [main, other.volume]) expect(volume.readdirSync("/w")).toEqual(["f"]);
  });

  // (what happens to one of two names of a file at the same time as to the other
  // isn't always the same everywhere)
  it.each([
    ["at the same time", false],
    ["one after the other, with hard links", true],
  ])("ends up with the same files as the others, whatever they do %s", (_when, hasLinks) => {
    for (let seed = 1; seed <= 100; seed++) {
      let state = seed * 7919;
      const random = (below: number): number => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return (state >> 8) % below;
      };
      const { main, processes, deliver } = setUp({ isLean, count: 3 });
      const paths = ["/w/f", "/w/g", "/w/d", "/w/d/x", "/w/d/y", "/w/d/e", "/w/d/e/z"];
      const done: string[] = [];
      for (let step = 0; step < 30; step++) {
        const index = random(processes.length);
        const process = processes[index];
        const { volume } = process;
        const [path, other] = [paths[random(paths.length)], paths[random(paths.length)]];
        const text = `${step},`;
        // (programs can't put something in a directory that doesn't exist)
        const at = (name: string): string => {
          volume.requireDirectoryOf(name, "open");
          return name;
        };
        const actions: Array<[string, () => void]> = [
          ["write", () => volume.writeFileSync(at(path), text)],
          ["append", () => process.append(path, text)],
          ["append", () => process.append(path, text)],
          ["mkdir", () => volume.mkdirSync(path)],
          ["remove", () => volume.removeTreeSync(path)],
          ["rename", () => volume.renameSync(path, at(other), { exact: true })],
          ["symlink", () => volume.symlinkSync(other, at(path))],
          ["link", () => hasLinks && volume.linkSync(path, at(other))],
          ["chmod", () => volume.chmodSync(path, 0o700 + random(8))],
          ["settle", () => volume.settleWrites()],
          ["to main", () => process.deliverToMain(1 + random(3))],
          ["from main", () => process.deliver(1 + random(3))],
          ["to main", () => process.deliverToMain(1 + random(3))],
          ["from main", () => process.deliver(1 + random(3))],
        ];
        const [name, run] = actions[random(actions.length)];
        vi.setSystemTime(seed * 100_000 + step * 1000);
        try {
          run();
          done.push(`${index} ${name} ${path} ${other}`);
          if (hasLinks) deliver();
        } catch {
          // (there is no such file, or there is one already)
        }
      }
      expect(deliver(), `seed ${seed} after\n${done.join("\n")}`).toBe(true);
      const expected = list(main);
      for (const [index, { volume }] of processes.entries()) {
        expect(list(volume), `seed ${seed}, process ${index} after\n${done.join("\n")}`).toEqual(expected);
      }
    }
  });
});
