// The names programs see of Node's own classes.
//
// The build shortens the names of functions and classes, but programs read
// these: console.log puts the class before an object, and packages compare
// `value.constructor.name`. Some classes also go by another name in this
// code base than in Node (`TcpSocket`). So every class a core module exports
// gets the name it is exported as. (esbuild's keepNames would do it for each
// closure, every time one is made.)

const named = new WeakSet<object>();

/** Gives a class or function the name programs should see. */
export function withName<T>(name: string, value: T): T {
  if ((value as { name?: string }).name !== name) {
    Object.defineProperty(value, "name", { value: name, configurable: true });
  }
  named.add(value as object);
  return value;
}

/**
 * Names the classes a core module exports as they are exported. (One with
 * several names needs withName: which comes first depends on the bundler.)
 */
export function nameClasses(exports: object): void {
  for (const key of Object.keys(exports)) {
    const first = key.charCodeAt(0);
    if (first < 65 || first > 90) continue;
    const value = (exports as Record<string, unknown>)[key];
    if (typeof value === "function" && !named.has(value)) withName(key, value);
  }
}
