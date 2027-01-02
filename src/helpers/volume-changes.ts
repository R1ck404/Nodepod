// What one process changed in its files, as it's told to the others.

import type { MemoryVolume, MetaChange, VolumeNodeInfo } from "../memory-volume.js";

interface FileFacts {
  mode?: number;
  mtimeMs?: number;
}

/** A part of a file, which was `before` bytes long. */
export type PieceChange = FileFacts & {
  kind: "piece";
  path: string;
  content: ArrayBuffer;
  at: number;
  before: number;
  /** It goes to the end, wherever that is. */
  isAppended: boolean;
};

export type VolumeChange =
  | ({ kind: "file"; path: string; content: ArrayBuffer } & FileFacts)
  | PieceChange
  // a file, for a process that gets what is in it when it needs that
  | ({ kind: "stale"; path: string; size?: number } & FileFacts)
  | { kind: "directory"; path: string; mode?: number }
  | { kind: "symlink"; path: string; target: string; type?: string }
  // another name of a file, which was like that
  | { kind: "link"; path: string; existing: string; size: number; mtimeMs: number }
  | { kind: "gone"; path: string }
  | ({ kind: "meta"; path: string } & MetaChange)
  // something in that directory
  | { kind: "listing"; path: string };

/** A copy that can be sent: bytes may be in shared memory, or belong to a larger buffer. */
function copyOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** What is at `path` now. */
export function describeEntry(volume: MemoryVolume, path: string, node = volume.inspectNode(path)): VolumeChange {
  if (!node) return { kind: "gone", path };
  const { mode, mtimeMs } = node;
  if (node.kind === "directory") return { kind: "directory", path, mode };
  if (node.kind === "symlink") return { kind: "symlink", path, target: node.target!, type: node.symlinkType };
  return { kind: "file", path, content: copyOf(volume.peekFileSync(path)), mode, mtimeMs };
}

/** What others need to know to have the same at `path`, when something changed there. */
export function describeChange(volume: MemoryVolume, path: string): VolumeChange {
  const node = volume.inspectNode(path);
  const { created, piece, linkOf } = volume.announced(path);
  if (node && linkOf !== undefined) return { kind: "link", path, existing: linkOf, size: node.size, mtimeMs: node.mtimeMs };
  return (node && piece && describePiece(volume, path, node, piece, created)) ?? describeEntry(volume, path, node);
}

function describePiece(
  volume: MemoryVolume,
  path: string,
  { mode, mtimeMs }: VolumeNodeInfo,
  { at, end, before, isAppended }: NonNullable<ReturnType<MemoryVolume["announced"]>["piece"]>,
  created = false,
): PieceChange | null {
  // one that is made anew replaces what another process made meanwhile, and
  // the main thread may not have the rest of a package's file at hand
  if ((created && !isAppended) || path.includes("/node_modules/")) return null;
  const content = copyOf(volume.peekFileSync(path).subarray(at, end));
  return { kind: "piece", path, content, at, before, isAppended, mode, mtimeMs };
}

/** The same without what is in the file. */
export function withoutContent(change: VolumeChange): VolumeChange {
  if (change.kind !== "file" && change.kind !== "piece") return change;
  const { path, mode, mtimeMs, content } = change;
  const size = change.kind === "file" ? content.byteLength : Math.max(change.before, change.at + content.byteLength);
  return { kind: "stale", path, size, mode, mtimeMs };
}

/** Makes the same change here. */
export function applyChange(volume: MemoryVolume, change: Exclude<VolumeChange, PieceChange>): void {
  const { path } = change;
  switch (change.kind) {
    case "file":
      volume.mountEntries([{ ...change, content: new Uint8Array(change.content) }], { notify: true });
      return;
    case "directory":
      volume.mountEntries([change], { notify: true });
      return;
    case "symlink":
      volume.mountEntries([{ path, kind: "symlink", target: change.target, symlinkType: change.type }], { notify: true });
      return;
    case "link":
      if (volume.linksOf(path).includes(change.existing)) return;
      if (volume.inspectNode(path)) volume.removeTreeSync(path);
      volume.linkSync(change.existing, path);
      return;
    case "stale": {
      const parent = path.slice(0, path.lastIndexOf("/")) || "/";
      if (!volume.inspectNode(parent)) volume.mkdirSync(parent, { recursive: true });
      volume.markLazyInvalidated(path, { ...change, notify: true });
      return;
    }
    case "gone":
      // (a link itself, not what it leads to)
      if (volume.inspectNode(path)) volume.removeTreeSync(path);
      return;
    case "meta":
      if (volume.inspectNode(path)) volume.changeMetaSync(path, change);
      return;
    case "listing":
      volume.relistLazy([path]);
  }
}

/** Whether the file to link is still here, and the same. */
export function fitsLink(volume: MemoryVolume, { existing, size, mtimeMs }: Extract<VolumeChange, { kind: "link" }>): boolean {
  const node = volume.inspectNode(existing);
  return node?.kind === "file" && node.resident && node.size === size && node.mtimeMs === mtimeMs;
}

/** Whether the file is here what it was where the piece was written. */
export function fitsPiece(volume: MemoryVolume, { path, before }: PieceChange): boolean {
  const node = volume.inspectNode(path);
  return node?.kind === "file" && node.resident && node.size === before;
}

/** Writes the piece here too. It returns where that was, or null if there is no such file (anymore). */
export function applyPiece(volume: MemoryVolume, change: PieceChange): PieceChange | null {
  const { path, content, isAppended, mode, mtimeMs } = change;
  const node = volume.inspectNode(path);
  // (another process may have removed a log: the next line starts a new one)
  const parent = volume.inspectNode(path.slice(0, path.lastIndexOf("/")) || "/");
  if (node ? node.kind !== "file" : !isAppended || parent?.kind !== "directory") return null;
  const file = volume.openFileHandleSync(path, { createMode: mode ?? 0o644 });
  const before = file.length;
  const at = isAppended ? before : change.at;
  file.writeAt(new Uint8Array(content), at, isAppended);
  file.close();
  if (mtimeMs !== undefined) volume.changeMetaSync(path, { mtimeMs });
  return { ...change, at, before };
}
