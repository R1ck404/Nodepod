// ES module bindings are live: an importer sees it when the exporting module
// assigns an exported variable again. Converted to CommonJS, an importer
// copies what it imports, so the exporter has to tell it.
//
// Few modules assign one after they have loaded, and only those are "live"
// here: `esmToCjs` has their assignments call `exporter()`'s function.
// Importing any other module costs a lookup.

/** Reads the importer's bindings from the exports again. */
export type UpdateBindings = (exports: any) => void;

interface Importer {
  update: UpdateBindings;
  /** the exports it reads */
  names: Set<string>;
  /** its own exports, when it exports some of them in turn */
  own: object | null;
}

const importersOf = new WeakMap<object, Importer[]>();

/** Whether the values of a module's exports may still change. */
export const isLive = (exports: unknown): boolean => importersOf.has(exports as object);

export function makeLive(exports: object): Importer[] {
  let importers = importersOf.get(exports);
  if (!importers) importersOf.set(exports, (importers = []));
  return importers;
}

/**
 * For a module that assigns its exported variables later on: a function to
 * call after each assignment, with its result and the name of the export.
 */
export function liveExporter(exports: object): <V>(result: V, name: string) => V {
  const importers = makeLive(exports);
  return (result, name) => {
    if (importers.length > 0) tellImporters(exports, importers, name);
    return result;
  };
}

function tellImporters(exports: object, importers: Importer[], name: string): void {
  for (const importer of importers) {
    if (importer.names.has(name)) updateImporter(exports, importer.update, importer.own);
  }
}

/** Updates an importer, and then those of the exports that changes. */
export function updateImporter(exports: object, update: UpdateBindings, own: object | null): void {
  const importers = own && importersOf.get(own);
  if (!importers || importers.length === 0) {
    update(exports);
    return;
  }
  const values = own as Record<string, unknown>;
  const before = new Map<string, unknown>();
  for (const importer of importers) for (const name of importer.names) before.set(name, values[name]);
  update(exports);
  // only what changed, which ends a circle of re-exports
  for (const [name, value] of before) {
    if (!Object.is(values[name], value)) tellImporters(own, importers, name);
  }
}

/** Keeps an importer in step with a live module. False when it isn't one. */
export function followExports(exports: unknown, update: UpdateBindings, own: object | null): boolean {
  const importers = importersOf.get(exports as object);
  if (!importers) return false;
  if (own) makeLive(own);
  const names = new Set<string>();
  const reader = new Proxy(exports as Record<string, unknown>, {
    get(target, name) {
      if (typeof name === "string") names.add(name);
      return target[name as string];
    },
  });
  updateImporter(reader, update, own);
  importers.push({ update, names, own });
  return true;
}
