// What `import * as ns` and import() give for an ES module: the object the
// converted module puts its exports on.
//
// A module whose only export is its default assigns that to `module.exports`
// instead, which is what require() gives. Importing it gives the same kind of
// object as any other ES module, with the value as its `default`.

interface Loading {
  exports: unknown;
}

const namespaceOf = new WeakMap<Loading, Record<string, unknown>>();
const namespaces = new WeakSet<object>();

/** Call before an ES module runs: its exports are its namespace. */
export function startNamespace(module: Loading): void {
  const namespace = module.exports as Record<string, unknown>;
  namespaceOf.set(module, namespace);
  namespaces.add(namespace);
}

/** What importing a module gives, as opposed to requiring it. */
export function importedFrom(module: Loading): unknown {
  const namespace = namespaceOf.get(module);
  if (!namespace) return module.exports;
  if (module.exports !== namespace && !Object.prototype.hasOwnProperty.call(namespace, "default")) {
    namespace.default = module.exports;
  }
  return namespace;
}

export const isModuleNamespace = (value: unknown): boolean => namespaces.has(value as object);
