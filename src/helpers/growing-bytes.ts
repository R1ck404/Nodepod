/**
 * The bytes of a file while it is being written. They are changed in place, in
 * storage with room to grow: copying the whole file for every write would make
 * a file of many small pieces take ages.
 *
 * `bytes` is a new view after each change. Someone who was given an earlier
 * one never sees it change, as long as lend() was told about it.
 */
export class GrowingBytes {
  bytes: Uint8Array;
  #storage: Uint8Array;
  // how many bytes from the start someone else may be looking at
  #lent: number;

  /** `content` belongs to others: it's replaced as soon as it has to change. */
  constructor(content: Uint8Array) {
    this.bytes = content;
    this.#storage = content;
    this.#lent = content.length;
  }

  /** Someone keeps the current bytes. */
  lend(): void {
    this.#lent = Math.max(this.#lent, this.bytes.length);
  }

  write(data: Uint8Array, at: number): void {
    const { length } = this.bytes;
    this.#prepare(Math.min(at, length), Math.max(length, at + data.length));
    if (at > length) this.#storage.fill(0, length, at);
    this.#storage.set(data, at);
  }

  /** Cuts the end off, or adds zeros. */
  resize(length: number): void {
    const previous = this.bytes.length;
    if (length === 0) {
      this.#storage = this.bytes = new Uint8Array(0);
      this.#lent = 0;
    } else if (length < previous) {
      this.bytes = this.#storage.subarray(0, length);
    } else if (length > previous) {
      this.#prepare(previous, length);
      this.#storage.fill(0, previous, length);
    }
  }

  /** Gives back the room that turned out not to be needed. */
  trim(): void {
    const spare = this.#storage.length - this.bytes.length;
    if (spare > this.bytes.length / 4) this.#moveTo(this.bytes.length);
  }

  /** Makes room for `length` bytes, of which those after `from` are going to change. */
  #prepare(from: number, length: number): void {
    const room = this.#storage.length;
    if (length > room) {
      // (a file is often written in one go: room to spare is for the second time)
      const grew = this.#lent < room;
      this.#moveTo(grew ? Math.max(length, room * 2) : length);
    } else if (from < this.#lent) {
      this.#moveTo(room);
    }
    this.bytes = this.#storage.subarray(0, length);
  }

  #moveTo(room: number): void {
    const storage = new Uint8Array(room);
    storage.set(this.bytes);
    this.#storage = storage;
    this.#lent = 0;
    this.bytes = storage.subarray(0, this.bytes.length);
  }
}
