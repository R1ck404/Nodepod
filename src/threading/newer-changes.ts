import type { VolumeChange } from "../helpers/volume-changes.js";

type Meta = Extract<VolumeChange, { kind: "meta" }>;

/**
 * Changes to files that are newer than those that are still on their way.
 * What this process changed itself, for one: the main thread puts that on top
 * of what another process did meanwhile, and so does this process, by leaving
 * out the older one.
 */
export class NewerChanges {
  #count = 0;
  #forgotten = 0;
  // in the order of their numbers, with that of the last one that left nothing
  // of what was in there (a directory can be made where there is one already)
  #last = new Map<string, { number: number; kind: VolumeChange["kind"]; cleared: number }>();
  #metas: Array<{ number: number; change: Meta }> = [];

  add(change: VolumeChange): void {
    const number = ++this.#count;
    if (change.kind === "meta") {
      this.#metas.push({ number, change });
      return;
    }
    const { path, kind } = change;
    const cleared = kind === "directory" ? (this.#last.get(path)?.cleared ?? 0) : number;
    this.#last.delete(path);
    this.#last.set(path, { number, kind, cleared });
  }

  /** The first `count` are known everywhere now. */
  forget(count = this.#count): void {
    this.#forgotten = Math.max(this.#forgotten, count);
    for (const [path, { number }] of this.#last) {
      if (number > count) break;
      this.#last.delete(path);
    }
    if (this.#metas.length > 0) this.#metas = this.#metas.filter(({ number }) => number > count);
  }

  /** What the last one was of those at `path` itself. */
  latest(path: string): VolumeChange["kind"] | undefined {
    return this.#last.get(path)?.kind;
  }

  /** The permissions and such that `path` got. */
  metasOf(path: string): Meta[] {
    return this.#metas.flatMap(({ change }) => (change.path === path ? [change] : []));
  }

  /** Whether one decides what is at `path`: there, or above it. */
  covers(path: string): boolean {
    if (this.#last.size === 0) return false;
    if (this.#last.has(path)) return true;
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const above = this.#last.get(path.slice(0, end));
      if (above && above.cleared > this.#forgotten) return true;
    }
    return false;
  }

  /** Whether there is one in the directory `path`. */
  isIn(path: string): boolean {
    for (const changed of this.#last.keys()) if (changed.startsWith(`${path}/`)) return true;
    return false;
  }
}
