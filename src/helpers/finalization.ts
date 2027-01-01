// process.finalization: cleaning up after an object when the process ends,
// unless the object itself is gone by then.

import { invalidArgType } from "./argument-errors.js";

type ExitEvent = "exit" | "beforeExit";
type Cleanup = (object: object, event: ExitEvent) => void;
interface Entry {
  object: WeakRef<object>;
  cleanup: Cleanup;
}

export interface Finalization {
  register(object: object, cleanup: Cleanup): void;
  registerBeforeExit(object: object, cleanup: Cleanup): void;
  unregister(object: object): void;
}

interface ExitEmitter {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

export function createFinalization(process: ExitEmitter): Finalization {
  const entries: Record<ExitEvent, Set<Entry>> = { exit: new Set(), beforeExit: new Set() };
  const run = (event: ExitEvent) => () => {
    const waiting = [...entries[event]];
    entries[event].clear();
    for (const { object, cleanup } of waiting) {
      const target = object.deref();
      if (target !== undefined) cleanup(target, event);
    }
  };
  const listeners: Record<ExitEvent, () => void> = { exit: run("exit"), beforeExit: run("beforeExit") };

  const drop = (isDone: (entry: Entry) => boolean) => {
    for (const event of ["exit", "beforeExit"] as const) {
      const had = entries[event].size;
      for (const entry of entries[event]) if (isDone(entry)) entries[event].delete(entry);
      if (had > 0 && entries[event].size === 0) process.removeListener(event, listeners[event]);
    }
  };
  const collected = new FinalizationRegistry<Entry>((gone) => drop((entry) => entry === gone));

  const add = (event: ExitEvent, object: object, cleanup: Cleanup) => {
    if (object === null || (typeof object !== "object" && typeof object !== "function")) {
      throw invalidArgType("obj", "of type object", object);
    }
    if (entries[event].size === 0) {
      process.removeListener(event, listeners[event]);
      process.on(event, listeners[event]);
    }
    const entry = { object: new WeakRef(object), cleanup };
    entries[event].add(entry);
    collected.register(object, entry, object);
  };

  return {
    register: (object, cleanup) => add("exit", object, cleanup),
    registerBeforeExit: (object, cleanup) => add("beforeExit", object, cleanup),
    unregister(object) {
      if (object === null || (typeof object !== "object" && typeof object !== "function")) return;
      collected.unregister(object);
      drop((entry) => entry.object.deref() === object);
    },
  };
}
