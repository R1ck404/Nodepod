import type { MemoryVolume } from "../memory-volume.js";
import { isInternalVfsPath } from "../constants/internal-vfs-paths.js";
import { applyChange, applyPiece, describeChange, describeEntry, fitsLink, fitsPiece, type VolumeChange } from "../helpers/volume-changes.js";
import { NewerChanges } from "./newer-changes.js";
import type { MainToWorker_VFSSync, VFSCatchUp, WorkerToMain_VFSChange, WorkerToMain_VFSMissed } from "./worker-protocol.js";

type Post = (message: WorkerToMain_VFSChange | WorkerToMain_VFSMissed, transfer: Transferable[]) => void;

/**
 * Keeps the files of a process the same as the main thread's.
 *
 * What others did reaches this process a little later, and what it did itself
 * reaches the main thread later too. That makes all changes one by one, in the
 * order they come in, and every process has to end up with the same.
 */
export class VolumeSync {
  #volume: MemoryVolume;
  #post: Post;
  // others' changes are made here: those aren't this process's own
  #isOthers = false;
  // this process's own changes, in one message for all of a notification burst
  // (see MemoryVolume.onNotificationBurst), like a moved package
  #changes: VolumeChange[] = [];
  #burstDepth = 0;
  // those that weren't made on the main thread yet when it sent its last message
  #own = new NewerChanges();
  // what a program did while this process waited for it, until the messages
  // from before that have come in
  #caughtUp = new NewerChanges();
  #received = 0;
  #sentBefore = 0;

  constructor(volume: MemoryVolume, post: Post) {
    this.#volume = volume;
    this.#post = post;
    volume.watch("/", { recursive: true }, (_event, filename) => {
      if (!filename || this.#isOthers || isInternalVfsPath(filename)) return;
      try {
        this.#tell(describeChange(volume, filename.startsWith("/") ? filename : `/${filename}`));
      } catch {
        /* (it has changed again) */
      }
    });
    // (metadata changes fire no watchers)
    volume.onMetaChange((path, change) => {
      if (!this.#isOthers && !isInternalVfsPath(path)) this.#tell({ kind: "meta", path, ...change });
    });
    volume.onNotificationBurst((isStart) => {
      if (isStart) this.#burstDepth++;
      else if (this.#burstDepth > 0 && --this.#burstDepth === 0) this.flush();
    });
  }

  #tell(change: VolumeChange): void {
    this.#own.add(change);
    this.#changes.push(change);
    if (this.#burstDepth === 0) this.flush();
  }

  /** Tells what is at `path`, all of it. */
  tellAll(path: string): void {
    this.#tell(describeEntry(this.#volume, path));
  }

  /** Sends what waits. Any other message has to come after this, to keep the order. */
  flush(): void {
    if (this.#changes.length === 0) return;
    const changes = this.#changes;
    this.#changes = [];
    const contents: ArrayBuffer[] = [];
    for (const change of changes) if (change.kind === "file" || change.kind === "piece") contents.push(change.content);
    this.#post({ type: "vfs-change", changes }, contents);
  }

  /** Changes files without telling the main thread: it knows. */
  asOthersDid(run: () => void): void {
    const before = this.#isOthers;
    this.#isOthers = true;
    try {
      run();
    } finally {
      this.#isOthers = before;
    }
  }

  /** The main thread made the first `count` of this process's changes. */
  confirm(count: number): void {
    this.#own.forget(count);
  }

  /** Something that another process did. */
  receive({ change, seen }: Pick<MainToWorker_VFSSync, "change" | "seen">): void {
    this.#received++;
    // (what this process is still writing there goes on top)
    const { path } = change;
    this.#volume.settleWrites(path);
    this.#own.forget(seen);
    if (this.#received > this.#sentBefore) this.#caughtUp.forget();
    if (!this.#isOlder(path)) {
      this.#make(change);
      for (const newer of this.#own.metasOf(path)) this.#make(newer);
    }
    // (the rest of the file is what the other one made of it)
    else if (this.#own.latest(path) === "piece") this.#fetchAnew(change);
    // (the directory is another one)
    else if (this.#own.latest(path) === "directory" && replaces(change)) this.#removeOlder(path);
  }

  /** What others did while this process waited. It returns what tells who watches the files. */
  catchUp({ changes, sent }: VFSCatchUp): () => void {
    // (before it answered, the main thread made all changes of this process)
    this.#own.forget();
    this.#sentBefore = sent;
    const tell = this.#volume.quietly(() => {
      for (const change of changes) {
        if (this.#received < sent) this.#caughtUp.add(change);
        this.#make(change);
      }
    });
    return () => this.asOthersDid(tell);
  }

  /** Whether what is at `path` is newer than what comes in now. */
  #isOlder(path: string): boolean {
    return this.#own.covers(path) || this.#caughtUp.covers(path);
  }

  #hasNewerIn(directory: string): boolean {
    return this.#own.isIn(directory) || this.#caughtUp.isIn(directory);
  }

  #make(change: VolumeChange): void {
    const { path, kind } = change;
    try {
      if (replaces(change) && this.#hasNewerIn(path) && this.#volume.inspectNode(path)?.kind === "directory") {
        this.#empty(path);
      } else if (kind === "piece") {
        if (fitsPiece(this.#volume, change)) this.asOthersDid(() => applyPiece(this.#volume, change));
        else this.#fetchAnew(change);
      } else if (kind === "link" && !fitsLink(this.#volume, change)) {
        this.#fetchAnew(change);
      } else {
        this.asOthersDid(() => applyChange(this.#volume, change));
      }
    } catch (error) {
      console.warn(`[Nodepod] "${path}" isn't what another process made of it:`, error);
    }
  }

  /** Removes what is in a directory, except what is newer. */
  #removeOlder(directory: string): void {
    for (const name of this.#volume.readdirSync(directory)) {
      const path = `${directory}/${name}`;
      if (this.#isOlder(path)) continue;
      const isDirectory = this.#volume.inspectNode(path)?.kind === "directory";
      if (isDirectory && this.#hasNewerIn(path)) this.#empty(path);
      else this.asOthersDid(() => this.#volume.removeTreeSync(path));
    }
  }

  /** Another process removed a directory that this one put something in since: the main thread knows what is left. */
  #empty(directory: string): void {
    this.#removeOlder(directory);
    this.#ask(directory);
  }

  /** The main thread knows what is there after this change. This process can't tell. */
  #fetchAnew({ path, kind }: VolumeChange): void {
    const isFile = kind === "file" || kind === "stale" || kind === "piece" || kind === "link";
    if (isFile && this.#volume.canPull) {
      // (its size isn't certain)
      this.asOthersDid(() => applyChange(this.#volume, { kind: "stale", path }));
    } else {
      this.#ask(path);
    }
  }

  #ask(path: string): void {
    this.flush();
    this.#post({ type: "vfs-missed", path }, []);
  }
}

/** Whether nothing is left of a directory that was there. */
const replaces = ({ kind }: VolumeChange): boolean => kind !== "directory" && kind !== "meta" && kind !== "listing";
