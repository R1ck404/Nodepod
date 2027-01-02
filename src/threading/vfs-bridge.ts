// syncs the canonical MemoryVolume with worker VFS clones
// creates snapshots for init, applies worker writes, broadcasts changes

import type { MemoryVolume } from "../memory-volume.js";
import { isInternalVfsPath } from "../constants/internal-vfs-paths.js";
import { applyChange, applyPiece, describeChange, describeEntry, fitsLink, type VolumeChange } from "../helpers/volume-changes.js";
import type { VFSBinarySnapshot, VFSSnapshotEntry } from "./worker-protocol.js";
import type { SharedVFSController } from "./shared-vfs.js";

const VFS_CHUNK_SIZE = 4 * 1024 * 1024; // 4MB

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";

export class VFSBridge {
  private _volume: MemoryVolume;
  private _broadcaster: ((change: VolumeChange, excludePid: number) => void) | null = null;
  private _sharedVFS: SharedVFSController | null = null;
  // while a change of a process is made here: the others are told of it as it is
  private _suppressWatch = false;
  private _warnedSharedVFSDrop = false;
  // called after a worker's bulk mount; used to page package packs back out
  private _onWorkerSnapshot: ((snapshot: VFSBinarySnapshot) => void) | null = null;

  constructor(volume: MemoryVolume) {
    this._volume = volume;
  }

  setBroadcaster(fn: (change: VolumeChange, excludePid: number) => void): void {
    this._broadcaster = fn;
  }

  // whether any process would receive a broadcast right now: with none (a
  // process started later gets a snapshot), main-thread writes skip copying
  // each changed file for nobody
  private _hasBroadcastTargets: ((excludePid: number) => boolean) | null = null;

  setBroadcastTargets(fn: ((excludePid: number) => boolean) | null): void {
    this._hasBroadcastTargets = fn;
  }

  onWorkerSnapshot(fn: ((snapshot: VFSBinarySnapshot) => void) | null): void {
    this._onWorkerSnapshot = fn;
  }

  setSharedVFS(controller: SharedVFSController, hydrate = false): void {
    this._sharedVFS = controller;
    if (hydrate) this._hydrateSharedVFS();
  }

  clearSharedVFS(): void {
    this._sharedVFS = null;
  }

  private _hydrateSharedVFS(): void {
    this._walkVolume("/", (path, isDirectory, content) => {
      if (isDirectory) this._sharedVFSWriteDirectory(path);
      else if (content) this._sharedVFSWrite(path, content);
    });
  }

  // packs all files into one ArrayBuffer plus a manifest.
  // excludeDirNames (lean spawn mode): directories with these names are
  // recorded as empty dir entries but not descended into — the worker
  // hydrates their contents lazily via the fs proxy.
  createSnapshot(opts?: { excludeDirNames?: string[] }): VFSBinarySnapshot {
    const manifest: VFSSnapshotEntry[] = [];
    const chunks: Uint8Array[] = [];
    const linkedContent = new Map<number, { offset: number; length: number }>();
    let totalSize = 0;
    const exclude =
      opts?.excludeDirNames && opts.excludeDirNames.length > 0
        ? new Set(opts.excludeDirNames)
        : null;

    this._walkVolume("/", (path, isDirectory, content, metadata) => {
      if (isDirectory) {
        manifest.push({
          path,
          offset: 0,
          length: 0,
          isDirectory: true,
          ...metadata,
        });
      } else if (content || metadata?.symlinkTarget !== undefined) {
        const linked = metadata?.inode !== undefined && (metadata.nlink ?? 1) > 1
          ? linkedContent.get(metadata.inode)
          : undefined;
        manifest.push({
          path,
          offset: linked?.offset ?? totalSize,
          length: linked?.length ?? content?.byteLength ?? 0,
          isDirectory: false,
          ...metadata,
        });
        if (content && !linked) {
          if (metadata?.inode !== undefined && (metadata.nlink ?? 1) > 1) {
            linkedContent.set(metadata.inode, { offset: totalSize, length: content.byteLength });
          }
          chunks.push(content);
          totalSize += content.byteLength;
        }
      }
    }, exclude);

    const data = new ArrayBuffer(totalSize);
    const view = new Uint8Array(data);
    let offset = 0;
    for (const chunk of chunks) {
      view.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const snapshot: VFSBinarySnapshot = { manifest, data };
    if (exclude) snapshot.lazyDirNames = opts!.excludeDirNames!.slice();
    return snapshot;
  }

  // split into chunks for large transfers
  createChunkedSnapshots(): { chunkIndex: number; totalChunks: number; data: ArrayBuffer; manifest: VFSSnapshotEntry[] }[] {
    // Build each output directly from the volume. Constructing one full
    // snapshot first doubled the payload allocation at peak.
    const pending: Array<{ data: ArrayBuffer; manifest: VFSSnapshotEntry[] }> = [];
    let entries: VFSSnapshotEntry[] = [];
    let dataParts: Uint8Array[] = [];
    let chunkBytes = 0;
    const linkedContent = new Map<number, { entries: VFSSnapshotEntry[]; offset: number; length: number }>();

    const flush = (): void => {
      if (entries.length === 0) return;
      const data = new ArrayBuffer(chunkBytes);
      const view = new Uint8Array(data);
      let offset = 0;
      for (const part of dataParts) {
        view.set(part, offset);
        offset += part.byteLength;
      }
      pending.push({ data, manifest: entries });
      entries = [];
      dataParts = [];
      chunkBytes = 0;
    };

    this._walkVolume("/", (path, isDirectory, content, metadata) => {
      if (isDirectory || metadata?.symlinkTarget !== undefined) {
        entries.push({ path, offset: 0, length: 0, isDirectory, ...metadata });
        return;
      }
      if (!content) return;
      const linked = metadata?.inode !== undefined && (metadata.nlink ?? 1) > 1
        ? linkedContent.get(metadata.inode)
        : undefined;
      if (linked) {
        // Keep all aliases in the chunk owning their payload. That also
        // preserves hardlinks when chunks are mounted one at a time.
        linked.entries.push({ path, offset: linked.offset, length: linked.length, isDirectory: false, ...metadata });
        return;
      }
      if (chunkBytes > 0 && chunkBytes + content.byteLength > VFS_CHUNK_SIZE) flush();
      entries.push({ path, offset: chunkBytes, length: content.byteLength, isDirectory: false, ...metadata });
      if (metadata?.inode !== undefined && (metadata.nlink ?? 1) > 1) {
        linkedContent.set(metadata.inode, { entries, offset: chunkBytes, length: content.byteLength });
      }
      dataParts.push(content);
      chunkBytes += content.byteLength;
    });

    flush();
    if (pending.length === 0) pending.push({ data: new ArrayBuffer(0), manifest: [] });
    return pending.map((chunk, chunkIndex) => ({
      ...chunk,
      chunkIndex,
      totalChunks: pending.length,
    }));
  }

  /**
   * Makes a change of a process here too, and tells the others. It can be
   * "refused", when another process put something else there, or "wanted":
   * it takes more than was said, all that is in the file.
   */
  handleWorkerChange(change: VolumeChange, pid: number): "made" | "refused" | "wanted" {
    const { path, kind } = change;
    if (kind === "link" && !fitsLink(this._volume, change)) return "wanted";
    const parent = parentOf(path);
    const folder = this._volume.inspectNode(parent);
    if (folder && folder.kind !== "directory") return "refused";
    // (another process removed it meanwhile: all of them have it again)
    if (!folder && (kind === "file" || kind === "directory" || kind === "symlink" || kind === "link")) {
      this.handleWorkerChange({ kind: "directory", path: parent }, -1);
    }
    const made = this._makeChange(change);
    if (!made) return "refused";
    this._tell(made, pid);
    return "made";
  }

  /** What is at `path`, and in it. */
  describe(path: string): VolumeChange[] {
    const entry = describeEntry(this._volume, path);
    if (entry.kind !== "directory") return [entry];
    return [entry, ...this._volume.readdirSync(path).flatMap((name) => this.describe(`${path}/${name}`))];
  }

  /** Like a file that a process wrote, but it isn't told to any. */
  handleWorkerWrite(path: string, content: Uint8Array): void {
    this._makeChange({ kind: "file", path, content: new Uint8Array(content).buffer });
  }

  private _makeChange(change: VolumeChange): VolumeChange | null {
    const { path, kind } = change;
    this._suppressWatch = true;
    try {
      let made: VolumeChange | null = change;
      if (kind === "piece") {
        const piece = applyPiece(this._volume, change);
        // (the others may have no such file yet)
        made = piece?.before === 0 ? describeEntry(this._volume, path) : piece;
      } else if (kind === "file" && isInternalVfsPath(path)) {
        this._volume.writeCacheSync(path, new Uint8Array(change.content));
      } else {
        applyChange(this._volume, change);
      }
      if (this._sharedVFS) this._mirror(path);
      return made;
    } catch {
      return null;
    } finally {
      this._suppressWatch = false;
    }
  }

  /**
   * Makes an empty file or directory for a process, if there is nothing at
   * `path`. Others hear of it when that process says that it's there.
   */
  claim(path: string, kind: "file" | "directory"): boolean {
    if (this._volume.inspectNode(path)) return false;
    // (another process replaced its folder: what comes next is refused too)
    if (this._volume.inspectNode(parentOf(path))?.kind !== "directory") return true;
    this._suppressWatch = true;
    try {
      if (kind === "directory") this._volume.mkdirSync(path);
      else this._volume.writeFileSync(path, new Uint8Array(0));
    } finally {
      this._suppressWatch = false;
    }
    return true;
  }

  handleWorkerSnapshot(snapshot: VFSBinarySnapshot): void {
    this._suppressWatch = true;
    try {
      this._volume.mountBinarySnapshot(snapshot, false);
      if (this._sharedVFS) this._hydrateSharedVFS();
    } finally {
      this._suppressWatch = false;
    }
    this._onWorkerSnapshot?.(snapshot);
  }

  // writeFile returns false on table/data exhaustion — silent drops mean
  // workers stop seeing updates, so surface it once per session
  private _sharedVFSWrite(path: string, content: Uint8Array): void {
    if (!this._sharedVFS!.writeFile(path, content)) {
      this._warnSharedVFSDrop(path);
    }
  }

  private _sharedVFSWriteDirectory(path: string): void {
    if (!this._sharedVFS!.writeDirectory(path)) {
      this._warnSharedVFSDrop(path);
    }
  }

  private _warnSharedVFSDrop(path: string): void {
    if (!this._warnedSharedVFSDrop) {
      this._warnedSharedVFSDrop = true;
      const stats = this._sharedVFS!.getStats();
      console.warn(
        `[VFSBridge] SharedVFS write dropped for "${path}" (entries: ${stats.entries}, data: ${stats.dataUsed}/${stats.bufferSize} bytes). ` +
          `Workers may see stale reads. Further drops counted in getStats().droppedWrites.`,
      );
    }
  }

  // what is at `path` now, for who reads the shared memory
  private _mirror(path: string): void {
    const kind = this._volume.kindSync(path);
    if (kind === null) this._sharedVFS!.deleteFile(path);
    else if (kind === "directory") this._sharedVFSWriteDirectory(path);
    else this._sharedVFSWrite(path, this._volume.peekFileSync(path));
  }

  private _tell(change: VolumeChange, excludePid: number): void {
    const { path, kind } = change;
    this._broadcast(() => change, path, excludePid);
    if (kind !== "file" && kind !== "piece" && kind !== "meta") return;
    // (a process may have them as different files)
    for (const other of this._volume.linksOf(path)) {
      if (other === path) continue;
      this._broadcast(() => (kind === "meta" ? { ...change, path: other } : describeEntry(this._volume, other)), other, -1);
    }
  }

  private _broadcast(describe: () => VolumeChange, path: string, excludePid: number): void {
    if (!this._broadcaster || isInternalVfsPath(path)) return;
    if (this._hasBroadcastTargets && !this._hasBroadcastTargets(excludePid)) return;
    this._broadcaster(describe(), excludePid);
  }

  // watch the canonical volume and push changes to workers, returns unsubscribe fn
  watch(): () => void {
    const handle = this._volume.watch("/", { recursive: true }, (event, filename) => {
      if (!filename || this._suppressWatch) return;

      // watch callbacks get filenames relative to the watch root, so
      // writing /hello.txt while watching / comes through as "hello.txt".
      // SharedVFS and broadcast keys are absolute, promote it here.
      const absPath = filename.startsWith("/") ? filename : "/" + filename;
      if (isInternalVfsPath(absPath)) return;
      if (!this._sharedVFS && this._hasBroadcastTargets && !this._hasBroadcastTargets(-1)) return;

      // paged-out package content (memory.evictPackageContent): bring it
      // back in, then broadcast it
      if (this._volume.isPagedOut(absPath)) {
        void this._volume
          .ensureResident(absPath)
          .then(() => this._broadcastPath(absPath))
          .catch((e) => console.warn(`[VFSBridge] Watch error for "${absPath}":`, e));
        return;
      }
      this._broadcastPath(absPath);
    });

    const stopMeta = this._volume.onMetaChange((path, change) => {
      if (!this._suppressWatch && !isInternalVfsPath(path)) this._tell({ kind: "meta", path, ...change }, -1);
    });

    return () => {
      handle.close();
      stopMeta();
    };
  }

  private _broadcastPath(path: string): void {
    try {
      const change = describeChange(this._volume, path);
      if (this._sharedVFS) this._mirror(path);
      this._tell(change, -1);
    } catch (e) {
      console.warn(`[VFSBridge] Watch error for "${path}":`, e);
    }
  }

  private _walkVolume(
    dir: string,
    visitor: (path: string, isDirectory: boolean, content: Uint8Array | null, metadata?: Partial<VFSSnapshotEntry>) => void,
    excludeDirNames?: Set<string> | null,
  ): void {
    try {
      const entries = this._volume.readdirSync(dir);
      for (const name of entries) {
        const fullPath = dir === "/" ? `/${name}` : `${dir}/${name}`;
        if (isInternalVfsPath(fullPath)) continue;
        try {
          const lstat = this._volume.lstatSync(fullPath);
          if (lstat.isSymbolicLink()) {
            visitor(fullPath, false, null, { symlinkTarget: this._volume.readlinkSync(fullPath) });
            continue;
          }
          const stat = this._volume.statSync(fullPath);
          const metadata = {
            inode: stat.ino,
            mode: stat.mode,
            atimeMs: stat.atimeMs,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            nlink: stat.nlink,
          };
          if (stat.isDirectory()) {
            visitor(fullPath, true, null, metadata);
            // record the dir itself but don't descend — worker fetches lazily
            if (excludeDirNames?.has(name)) continue;
            this._walkVolume(fullPath, visitor, excludeDirNames);
          } else {
            // a bulk copy: packed package files stay packed
            const content = this._volume.peekFileSync(fullPath);
            visitor(fullPath, false, content, metadata);
          }
        } catch (e) {
          console.warn(`[VFSBridge] Failed to stat/read "${fullPath}":`, e);
        }
      }
    } catch (e) {
      console.warn(`[VFSBridge] Failed to read directory "${dir}":`, e);
    }
  }
}
