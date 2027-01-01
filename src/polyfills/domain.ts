// node:domain, which is deprecated: a domain gets the errors of what runs in
// it. That is what is thrown in run(), bind() and intercept(), and the 'error'
// events of emitters that are added to it. Node also follows callbacks that
// are started in a domain; what those throw isn't caught here.

import { nameClasses } from "../helpers/class-names.js";
import { EventEmitter } from "./events.js";

type AnyFunction = (this: any, ...args: any[]) => any;

export interface Domain extends EventEmitter {
  members: unknown[];
  enter(): void;
  exit(): void;
  add(member: unknown): void;
  remove(member: unknown): void;
  run<F extends AnyFunction>(fn: F, ...args: Parameters<F>): ReturnType<F> | undefined;
  bind<F extends AnyFunction>(fn: F): F;
  intercept(fn: AnyFunction): AnyFunction;
  dispose(): void;
}

// the domains that are entered, the current one last
const entered: Domain[] = [];
export let active: Domain | null = null;

function setActive(): void {
  active = entered.at(-1) ?? null;
  const proc = (globalThis as { process?: { domain?: Domain | null } }).process;
  if (proc) proc.domain = active;
}

/** Gives the error to the domain; without a listener there it's thrown on. */
function report(domain: Domain, error: unknown, details: Record<string, unknown>): void {
  if (domain.listenerCount("error") === 0) throw error;
  if (typeof error === "object" && error !== null) {
    for (const [key, value] of Object.entries(details)) {
      Object.defineProperty(error, key, { value, configurable: true, enumerable: false, writable: true });
    }
  }
  domain.emit("error", error);
}

function runIn(domain: Domain, call: () => unknown): any {
  domain.enter();
  try {
    return call();
  } catch (error) {
    // (an error in the listener isn't this domain's any more)
    domain.exit();
    report(domain, error, { domain, domainThrown: true });
  } finally {
    domain.exit();
  }
}

export const Domain = function Domain(this: any) {
  if (!new.target) return new (Domain as any)();
  EventEmitter.call(this);
  this.members = [];
  return this;
} as unknown as { new (): Domain; (): Domain; prototype: any };

Object.setPrototypeOf(Domain.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Domain, EventEmitter);

const methods: ThisType<Domain> & Record<string, AnyFunction> = {
  enter() {
    entered.push(this);
    setActive();
  },

  /** Leaves it, and those that were entered after it. */
  exit() {
    const index = entered.lastIndexOf(this);
    if (index === -1) return;
    entered.length = index;
    setActive();
  },

  add(member: any) {
    if (member.domain === this) return;
    member.domain?.remove?.(member);
    Object.defineProperty(member, "domain", { value: this, configurable: true, enumerable: false, writable: true });
    this.members.push(member);
    if (typeof member.emit !== "function" || member instanceof Domain) return;
    // an 'error' that the emitter has no listener for is the domain's
    const onError = (error: unknown): void => {
      if (member.listenerCount("error") > 1) return;
      report(this, error, { domainEmitter: member, domain: this, domainThrown: false });
    };
    listeners.set(member, onError);
    member.on("error", onError);
  },

  remove(member: any) {
    const index = this.members.indexOf(member);
    if (index === -1) return;
    this.members.splice(index, 1);
    member.domain = null;
    const onError = listeners.get(member);
    if (onError) member.removeListener("error", onError);
    listeners.delete(member);
  },

  run(fn: AnyFunction, ...args: unknown[]) {
    return runIn(this, () => Reflect.apply(fn, this, args));
  },

  bind(fn: AnyFunction) {
    const domain = this;
    function runBound(this: unknown, ...args: unknown[]): unknown {
      return runIn(domain, () => Reflect.apply(fn, this, args));
    }
    return Object.defineProperty(runBound, "domain", { value: this, configurable: true, writable: true });
  },

  /** For a callback: an error as its first argument goes to the domain, the rest to `fn`. */
  intercept(fn: AnyFunction) {
    const domain = this;
    function runIntercepted(this: unknown, error: unknown, ...args: unknown[]): unknown {
      if (error instanceof Error) {
        report(domain, error, { domainBound: fn, domainThrown: false, domain });
        return undefined;
      }
      return runIn(domain, () => Reflect.apply(fn, this, args));
    }
    return Object.defineProperty(runIntercepted, "domain", { value: this, configurable: true, writable: true });
  },

  dispose() {
    for (const member of [...this.members]) this.remove(member);
    this.exit();
  },
};
const listeners = new WeakMap<object, (error: unknown) => void>();

for (const [name, value] of Object.entries(methods)) {
  Object.defineProperty(Domain.prototype, name, { value, configurable: true, enumerable: true, writable: true });
}
nameClasses({ Domain });

export function create(): Domain {
  return new Domain();
}
export { create as createDomain };

const domainModule = { Domain, create, createDomain: create, active };
// (it changes, and the default export is what programs get)
Object.defineProperty(domainModule, "active", { get: () => active, enumerable: true });
export default domainModule;
