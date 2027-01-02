/** process.nextTick(), also where no program runs yet, or if one has put something else in its place. */
export function nextTick(run: () => void): void {
  const process = (globalThis as any).process;
  if (typeof process?.nextTick === "function") process.nextTick(run);
  else queueMicrotask(run);
}
