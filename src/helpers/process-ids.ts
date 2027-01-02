// The numbers of processes. Who starts one has to know its number at once, so
// each process hands out those of a range that is its own.

const RANGE = 1000;
const RANGES = 4000;

export class PidRange {
  private taken = 0;

  constructor(private readonly first: number, private readonly count = RANGE) {}

  take(isUsed: (pid: number) => boolean): number {
    for (let tries = 0; ; tries++) {
      const pid = this.first + (this.taken++ % this.count);
      if (!isUsed(pid) || tries === this.count) return pid;
    }
  }
}

/** Where the range of the children of the nth process starts. */
export const firstChildPid = (n: number): number => RANGE * (1 + (n % RANGES));
