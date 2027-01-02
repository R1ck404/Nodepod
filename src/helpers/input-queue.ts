// Input that waits for whoever reads it next.

export class InputQueue {
  private pieces: string[] = [];
  private length = 0;
  private waiting: Array<() => void> = [];
  private isEnded = false;

  /**
   * With a limit it is what a terminal keeps of what is typed ahead: the
   * oldest input goes, so that a program that never reads doesn't leave all
   * that was typed meanwhile to the next one.
   */
  constructor(private readonly limit = Infinity) {}

  get ended(): boolean {
    return this.isEnded;
  }

  push(text: string): void {
    if (this.isEnded || !text) return;
    if (text.length > this.limit) text = text.slice(-this.limit);
    this.pieces.push(text);
    this.length += text.length;
    // whole pieces, so that the escape sequence of a key isn't cut
    while (this.length > this.limit) this.length -= this.pieces.shift()!.length;
    this.wake();
  }

  end(): void {
    this.isEnded = true;
    this.wake();
  }

  /** All that is there now. */
  take(): string[] {
    this.length = 0;
    return this.pieces.splice(0);
  }

  /** The next piece, or null at the end. (Or if the signal says to stop.) */
  async read(signal?: AbortSignal): Promise<string | null> {
    while (!this.pieces.length) {
      if (this.isEnded || signal?.aborted) return null;
      await this.nextChange(signal);
    }
    const text = this.pieces.shift()!;
    this.length -= text.length;
    return text;
  }

  async readAll(signal?: AbortSignal): Promise<string> {
    let all = "";
    for (let text; (text = await this.read(signal)) !== null; ) all += text;
    return all;
  }

  /** The next line with its end, or what is left. Null at the end. */
  async readLine(signal?: AbortSignal): Promise<string | null> {
    let line = "";
    for (let text; (text = await this.read(signal)) !== null; ) {
      const end = text.indexOf("\n") + 1;
      if (!end) {
        line += text;
        continue;
      }
      if (end < text.length) {
        this.pieces.unshift(text.slice(end));
        this.length += text.length - end;
      }
      return line + text.slice(0, end);
    }
    return line || null;
  }

  private nextChange(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        resolve();
      };
      this.waiting.push(done);
      signal?.addEventListener("abort", done);
    });
  }

  private wake(): void {
    for (const done of this.waiting.splice(0)) done();
  }
}
