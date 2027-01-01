// ESM-to-CJS conversion via acorn AST, with regex fallback

import * as acorn from "acorn";
import { blank, keepLines } from "./helpers/keep-lines.js";
import { extractBindingNames, findLateAssignments } from "./helpers/late-assignments.js";

// Pre-compiled regex patterns for fallback paths (avoid per-call compilation)
const RE_AWAIT_QUICK = /\bawait\b/;
const RE_ASYNC_QUICK = /\basync\b/;
const RE_AWAIT_LOOKAHEAD = /(?<![.\w])await\s+(?=[\w$("'\[`!~+\-/])/;
const RE_AWAIT_LOOKAHEAD_G = /(?<![.\w])await\s+(?=[\w$("'\[`!~+\-/])/g;
const RE_ASYNC_FN_G = /(?<![.\w])async\s+(?=function[\s*(])/g;
const RE_ASYNC_PAREN_G = /(?<![.\w])async\s+(?=\()/g;
const RE_ASYNC_ARROW_G = /(?<![.\w])async\s+(?=\w+\s*=>)/g;
const RE_TYPE_IMPORT_BRACES = /import\s+type\s+\{[^}]*\}\s+from\s+['"][^'"]+['"]\s*;?/g;
const RE_TYPE_IMPORT_DEFAULT = /import\s+type\s+\w+\s+from\s+['"][^'"]+['"]\s*;?/g;
const RE_TYPE_IMPORT_STAR = /import\s+type\s+\*\s+as\s+\w+\s+from\s+['"][^'"]+['"]\s*;?/g;
const RE_MIXED_TYPE_IMPORT = /import\s+\{([^}]*\btype\s+\w+[^}]*)\}\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_TYPE_EXPORT_FROM = /export\s+type\s+\{[^}]*\}\s+from\s+['"][^'"]+['"]\s*;?/g;
const RE_TYPE_EXPORT = /export\s+type\s+\{[^}]*\}\s*;?/g;
const RE_IMPORT_STAR = /import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_IMPORT_DEFAULT_NAMED = /import\s+(\w+)\s*,\s*\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_IMPORT_DEFAULT = /import\s+(\w+)\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_IMPORT_NAMED = /import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_IMPORT_SIDE_EFFECT = /import\s+['"]([^'"]+)['"]\s*;?/g;
const RE_EXPORT_DEFAULT_CLASS = /export\s+default\s+class\s+(\w+)/g;
const RE_EXPORT_DEFAULT_FN_NAMED = /export\s+default\s+function\s+(\w+)/g;
const RE_EXPORT_DEFAULT_FN_ANON = /export\s+default\s+function\s*\(/g;
const RE_EXPORT_DEFAULT = /export\s+default\s+/g;
const RE_EXPORT_STAR_AS = /export\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_EXPORT_STAR = /export\s+\*\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_EXPORT_NAMED_FROM = /export\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/g;
const RE_EXPORT_NAMED = /export\s+\{([^}]+)\}\s*;?/g;
const RE_EXPORT_ASYNC_FN = /export\s+async\s+function\s+(\w+)/g;
const RE_EXPORT_FN = /export\s+function\s+(\w+)/g;
const RE_EXPORT_CLASS = /export\s+class\s+(\w+)/g;
const RE_EXPORT_VAR = /export\s+(?:const|let|var)\s+(\w+)\s*=/g;
const RE_AS_RENAME = /(\w+)\s+as\s+(\w+)/g;
const RE_TYPE_SPEC = /^\s*type\s+\w+/;
const RE_AS_SPLIT = /\s+as\s+/;

export interface ESMToCJSOptions {
  /**
   * Expression the module record's exports are reached through, e.g.
   * `__nodepodModule.exports`. Pure default exports assign to it; named
   * exports are written as properties of it. Defaults to `module.exports`
   * / `exports`. Passing a binding the module cannot shadow matters: a
   * bundled chunk that declares its own top-level `var exports = {...}`
   * (an inlined package.json is the usual source) would otherwise receive
   * every named export and the real module would export nothing.
   */
  exportTarget?: string;
  /**
   * Function static imports and re-exports load their module through.
   * Defaults to `require`; the script engine passes its own so it can tell
   * a module's static imports from its require() calls.
   */
  importCall?: string;
  /**
   * Keep what is imported in step with the exporter, which may still be
   * loading (a circular import) or assign an exported variable later on: the
   * bindings become `let`, and a `__liveImport(specifier, update, exports)`
   * call, which the module loader provides, reads them again when they
   * change. `exports` is 1 when the module exports some of them in turn.
   * See helpers/live-bindings.ts.
   */
  liveImports?: boolean;
}

/**
 * Apply `[start, end, replacement]` patches in one linear pass.
 *
 * Output matches the previous back-to-front `slice + concat` loop (sorted
 * by descending start, then descending end, stable): at equal positions the
 * later-pushed patch lands first. That loop re-flattened the whole string
 * per patch, which made large files quadratic.
 */
export function applyPatches(
  source: string,
  patches: Array<[number, number, string]>,
): string {
  if (patches.length === 0) return source;
  const order = patches.map((_, i) => i);
  order.sort((a, b) => {
    const pa = patches[a];
    const pb = patches[b];
    return pa[0] - pb[0] || pa[1] - pb[1] || b - a;
  });
  const parts: string[] = [];
  let pos = 0;
  for (const i of order) {
    const [s, e, r] = patches[i];
    if (s < pos) continue;
    parts.push(source.slice(pos, s), r);
    pos = e;
  }
  parts.push(source.slice(pos));
  return parts.join("");
}

export function esmToCjs(
  code: string,
  options: ESMToCJSOptions = {},
): string {
  try {
    return esmToCjsViaAst(code, options);
  } catch {
    return esmToCjsViaRegex(code, options);
  }
}

// `export * from`: every export of the source but its default, and none the
// module exports itself (its own exports win, wherever they are declared).
// No `Object` reference: modules may declare their own (typebox 1.x, #56).
// The leading `;` keeps a previous line without one from calling it.
// With `live`, the source's specifier, a changed export is copied again,
// unless the module has put its own in place since.
function exportStarFrom(target: string, source: string, live?: string): string {
  if (!live) {
    return `;(function (t, m) { var h = {}.hasOwnProperty; for (var k in m) if (k !== "default" && h.call(m, k) && !h.call(t, k)) t[k] = m[k]; })(${target}, ${source})`;
  }
  return `;(function (t, m, l) { var s = {}, h = s.hasOwnProperty, c = function (m) { for (var k in m) if (k !== "default" && h.call(m, k) && (h.call(s, k) ? t[k] === s[k] : !h.call(t, k))) t[k] = s[k] = m[k]; }; c(m); l && l(${live}, c, 1); })(${target}, ${source}, typeof __liveImport === "function" && __liveImport)`;
}

/** `target.name`, for an export whose name may be a string ("a-b"). */
function exportMember(target: string, exported: any): string {
  return exported.type === "Identifier"
    ? `${target}.${exported.name}`
    : `${target}[${JSON.stringify(exported.value)}]`;
}

// What `import x from` gives for the exports `m`: an ES module's default, or
// everything a CommonJS module exports. One compiled from an ES module counts
// as that, unless it has no default (uuid, tslib).
function defaultOf(m: string): string {
  return `${m} && ${m}.__esModule && "default" in ${m} ? ${m}.default : ${m}`;
}

/** `import x from`, or `import { default as x } from`. */
function importsDefault(specifier: any): boolean {
  return (
    specifier.type === "ImportDefaultSpecifier" ||
    (specifier.type === "ImportSpecifier" && (specifier.imported.name ?? specifier.imported.value) === "default")
  );
}

// An export that reads its binding each time: the value may still change.
// No `Object` reference, as above.
function liveExport(target: string, exported: any, local: string): string {
  const name = JSON.stringify(exported.name ?? exported.value);
  return `;({}).constructor.defineProperty(${target}, ${name}, { get() { return ${local}; }, enumerable: true })`;
}

/** The local variables that are exported, each with the names it has outside. */
function exportedLocals(body: any[]): Map<string, any[]> {
  const exported = new Map<string, any[]>();
  const add = (local: string, name: any): void => {
    const names = exported.get(local);
    if (names) names.push(name);
    else exported.set(local, [name]);
  };
  for (const node of body) {
    if (node.type === "ExportDefaultDeclaration") {
      if (/^(Function|Class)Declaration$/.test(node.declaration.type) && node.declaration.id) {
        add(node.declaration.id.name, { type: "Identifier", name: "default" });
      }
      continue;
    }
    if (node.type !== "ExportNamedDeclaration" || node.source) continue;
    for (const s of node.specifiers) add(s.local.name, s.exported);
    if (!node.declaration) continue;
    const declared =
      node.declaration.type === "VariableDeclaration"
        ? node.declaration.declarations.flatMap((d: any) => extractBindingNames(d.id))
        : [node.declaration.id.name];
    for (const name of declared) add(name, { type: "Identifier", name });
  }
  return exported;
}

/** What the statement declares or runs, without `export`; null for neither. */
function exportedStatement(node: any): any {
  switch (node.type) {
    case "ExportAllDeclaration":
    case "EmptyStatement":
      return null;
    case "ExportNamedDeclaration":
      return node.declaration; // null: export { a }
    case "ExportDefaultDeclaration":
      // an expression is most often `export default a`, next to the list
      return /^(?:Class|Function)Declaration$/.test(node.declaration.type) ? node.declaration : null;
  }
  return node;
}

/** Whether the statement does something when it is reached, other than importing. */
function runsCode(node: any): boolean {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "FunctionDeclaration":
    case "EmptyStatement":
      return false;
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration":
      return !!node.declaration && node.declaration.type !== "FunctionDeclaration";
    case "ExpressionStatement":
      // "use strict"
      return node.directive === undefined;
  }
  return true;
}

/**
 * Where the last statement starts that declares or runs something. An
 * `export { a }` after it sees the values the module leaves behind.
 */
function lastEffectStart(body: any[]): number {
  for (let i = body.length - 1; i >= 0; i--) {
    const statement = exportedStatement(body[i]);
    if (statement && statement.type !== "FunctionDeclaration") return body[i].start;
  }
  return -1;
}

/** The kind of each top-level binding, and where its declaration ends. */
function topLevelBindings(body: any[]): Map<string, { kind: string; end: number }> {
  const bindings = new Map<string, { kind: string; end: number }>();
  for (const node of body) {
    const statement = exportedStatement(node);
    const end = node.end;
    switch (statement?.type) {
      case "FunctionDeclaration":
      case "ClassDeclaration":
        if (statement.id) bindings.set(statement.id.name, { kind: statement.type === "ClassDeclaration" ? "class" : "function", end });
        break;
      case "VariableDeclaration":
        for (const d of statement.declarations) {
          for (const name of extractBindingNames(d.id)) bindings.set(name, { kind: statement.kind, end });
        }
        break;
      case "ImportDeclaration":
        for (const s of statement.specifiers) bindings.set(s.local.name, { kind: "import", end });
    }
  }
  return bindings;
}

// collect ESM→CJS patches from a pre-parsed AST, pushes into the patches array
export function collectEsmCjsPatches(
  ast: any,
  code: string,
  patches: Array<[number, number, string]>,
  options: ESMToCJSOptions = {},
): void {
  const hasDefaultExport = ast.body.some(
    (n: any) => n.type === "ExportDefaultDeclaration",
  );
  // ExportAllDeclaration covers `export * from` and `export * as X from`,
  // both produce named exports. without counting them mixed with a default
  // export, `module.exports = X` ends up clobbering the named ones. #56
  const hasNamedExport = ast.body.some(
    (n: any) =>
      n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration",
  );
  const mixedExports = hasDefaultExport && hasNamedExport;
  // generated statements share the line of the code they replace, so the
  // statements after them stay on theirs
  const replace = (start: number, end: number, replacement: string): void => {
    patches.push([start, end, keepLines(code.slice(start, end), replacement)]);
  };
  const defaultExportTarget = options.exportTarget ?? "module.exports";
  const namedTarget = options.exportTarget ?? "exports";
  const importCall = options.importCall ?? "require";
  // collected during the walk, prepended at the bottom of this fn
  const hoistedFunctionExports: string[] = [];
  // top-level function declarations, exportable before the body runs too
  const topLevelFunctions = new Set<string>();
  for (const node of ast.body) {
    if (node.type === "FunctionDeclaration" && node.id?.name) {
      topLevelFunctions.add(node.id.name);
    }
  }

  const exportedAs = exportedLocals(ast.body);
  const bindings = exportedAs.size > 0 ? topLevelBindings(ast.body) : null;
  // one that isn't known is a `var` inside a block
  const kindOf = (name: string): string => bindings!.get(name)?.kind ?? "var";
  const isVariable = (name: string): boolean => /^(let|var)$/.test(kindOf(name));
  // where the module assigns what it exports after it has loaded, or a
  // function or class, which is exported as it was declared, at any time
  const assignable = new Set<string>();
  const declared = new Set<string>();
  if (options.liveImports) {
    for (const name of exportedAs.keys()) {
      const kind = kindOf(name);
      if (kind !== "const" && kind !== "import") assignable.add(name);
      if (kind === "function" || kind === "class") declared.add(name);
    }
  }
  const late = assignable.size > 0 ? findLateAssignments(code, ast.body, assignable, declared) : [];
  const changing = new Set(late.flatMap((a) => a.names));
  let lastEffect: number | null = null;

  // What a module imports runs before its own code, also when the import is
  // further down: those go in front of the first statement that runs code.
  const firstToRun = ast.body.findIndex(runsCode);
  const lateImports: string[] = [];
  const replaceImport = (node: any, statement: string): void => {
    if (firstToRun === -1 || node.start < ast.body[firstToRun].start) {
      replace(node.start, node.end, statement);
    } else {
      lateImports.push(statement);
      // still ends a statement above it that has no semicolon
      replace(node.start, node.end, ";");
    }
  };

  for (const node of ast.body) {
    if (node.type === "ImportDeclaration") {
      const src = node.source.value;
      const specs = node.specifiers;

      if (specs.length === 0) {
        replaceImport(node, `${importCall}(${JSON.stringify(src)});`);
      } else {
        const defSpecs = specs.filter(importsDefault);
        const nsSpec = specs.find(
          (s: any) => s.type === "ImportNamespaceSpecifier",
        );
        const namedSpecs = specs.filter(
          (s: any) => s.type === "ImportSpecifier" && !importsDefault(s),
        );

        const lines: string[] = [];
        const tmpVar = `__import_${node.start}`;
        const needsTmp = defSpecs.length > 0 && specs.length > 1;
        // live bindings are reassigned once a circular exporter finishes
        const bind = options.liveImports ? "let" : "const";

        if (needsTmp) {
          lines.push(`const ${tmpVar} = ${importCall}(${JSON.stringify(src)})`);
          for (const s of defSpecs) lines.push(`${bind} ${s.local.name} = ${defaultOf(tmpVar)}`);
        } else if (defSpecs.length > 0) {
          lines.push(
            `${bind} ${defSpecs[0].local.name} = (function(m) { return ${defaultOf("m")}; })(${importCall}(${JSON.stringify(src)}))`,
          );
        }

        if (nsSpec) {
          if (!needsTmp) {
            lines.push(
              `const ${nsSpec.local.name} = ${importCall}(${JSON.stringify(src)})`,
            );
          } else {
            lines.push(`const ${nsSpec.local.name} = ${tmpVar}`);
          }
        }

        if (namedSpecs.length > 0) {
          const binds = namedSpecs
            .map((s: any) =>
              s.imported.name === s.local.name
                ? s.local.name
                : `${s.imported.name ?? JSON.stringify(s.imported.value)}: ${s.local.name}`,
            )
            .join(", ");
          if (needsTmp) {
            lines.push(`${bind} { ${binds} } = ${tmpVar}`);
          } else {
            lines.push(`${bind} { ${binds} } = ${importCall}(${JSON.stringify(src)})`);
          }
        }

        // A circular import hands over the exporter's partial exports:
        // `export const` values (and a later `module.exports = ...`) aren't
        // there yet. Real ESM bindings are live, so re-read them when the
        // exporter finishes (zod's core.js <-> util.js `globalConfig`,
        // astro's manifest/serialized.js <-> build/plugins/plugin-manifest.js).
        // The update's parameter is named per import, like tmpVar, so it
        // can't shadow a binding it assigns (`import { m } from ...`).
        if (options.liveImports && defSpecs.length + namedSpecs.length > 0) {
          const m = `__live_${node.start}`;
          const updates: string[] = [];
          for (const s of defSpecs) updates.push(`${s.local.name} = ${defaultOf(m)}`);
          for (const s of namedSpecs) {
            updates.push(`${s.local.name} = ${exportMember(m, s.imported)}`);
          }
          const passedOn = updates.length;
          for (const s of [...defSpecs, ...namedSpecs]) {
            for (const exported of exportedAs.get(s.local.name) ?? []) {
              updates.push(`${exportMember(namedTarget, exported)} = ${s.local.name}`);
            }
          }
          lines.push(
            `typeof __liveImport === "function" && __liveImport(${JSON.stringify(src)}, function (${m}) { ${updates.join("; ")}; }${updates.length > passedOn ? ", 1" : ""})`,
          );
        }
        replaceImport(node, lines.join("; ") + ";");
      }
    } else if (node.type === "ExportDefaultDeclaration") {
      const decl = node.declaration;
      const exportTarget = mixedExports
        ? `${namedTarget}.default`
        : defaultExportTarget;

      if (
        (decl.type === "FunctionDeclaration" ||
          decl.type === "ClassDeclaration") &&
        decl.id?.name
      ) {
        // Non-overlapping: remove "export default ", append binding
        patches.push([node.start, decl.start, blank(code.slice(node.start, decl.start))]);
        const name = decl.id.name;
        if (changing.has(name)) {
          const statement = `${liveExport(namedTarget, { type: "Identifier", name: "default" }, name)};`;
          if (decl.type === "FunctionDeclaration") hoistedFunctionExports.push(statement);
          else replace(node.end, node.end, statement);
        } else {
          replace(node.end, node.end, `;${exportTarget} = ${name};`);
        }
      } else {
        // Replace "export default " with assignment target
        replace(node.start, decl.start, `${exportTarget} = `);
      }
    } else if (node.type === "ExportNamedDeclaration") {
      if (node.declaration) {
        const decl = node.declaration;
        if (decl.type === "FunctionDeclaration") {
          const name = decl.id.name;
          // assignment goes at the top via hoistedFunctionExports below.
          // function decls are value-hoisted so prepending exports.X = X
          // before the body works, which fixes circular ESM (typebox's
          // instantiate.mjs <-> awaited/instantiate.mjs). #56
          patches.push([node.start, decl.start, blank(code.slice(node.start, decl.start))]);
          hoistedFunctionExports.push(
            changing.has(name) ? `${liveExport(namedTarget, decl.id, name)};` : `${namedTarget}.${name} = ${name};`,
          );
        } else if (decl.type === "ClassDeclaration") {
          const name = decl.id.name;
          // classes are TDZ, can't assign before the decl. keep trailing.
          // circular imports of class exports can still see undefined.
          patches.push([node.start, decl.start, blank(code.slice(node.start, decl.start))]);
          replace(
            node.end,
            node.end,
            changing.has(name) ? `${liveExport(namedTarget, decl.id, name)};` : `;${namedTarget}.${name} = ${name};`,
          );
        } else if (decl.type === "VariableDeclaration") {
          const needsLiveBinding = decl.kind === "let" || decl.kind === "var";
          const hasDestructuring = decl.declarations.some(
            (d: any) =>
              d.id.type === "ObjectPattern" || d.id.type === "ArrayPattern",
          );
          // Remove "export " prefix
          patches.push([node.start, decl.start, blank(code.slice(node.start, decl.start))]);
          // Append export bindings after declaration
          const bindings: string[] = [];
          if (hasDestructuring) {
            for (const d of decl.declarations) {
              for (const name of extractBindingNames(d.id)) {
                if (needsLiveBinding) {
                  bindings.push(
                    `Object.defineProperty(${namedTarget}, ${JSON.stringify(name)}, { get() { return ${name}; }, enumerable: true })`,
                  );
                } else {
                  bindings.push(`${namedTarget}.${name} = ${name}`);
                }
              }
            }
          } else {
            for (const d of decl.declarations) {
              if (needsLiveBinding) {
                bindings.push(
                  `Object.defineProperty(${namedTarget}, ${JSON.stringify(d.id.name)}, { get() { return ${d.id.name}; }, enumerable: true })`,
                );
              } else {
                bindings.push(`${namedTarget}.${d.id.name} = ${d.id.name}`);
              }
            }
          }
          replace(node.end, node.end, ";" + bindings.join("; ") + ";");
        }
      } else if (node.source) {
        const src = node.source.value;
        const reexport = `__reexport_${node.start}`;
        const copies = node.specifiers.map((spec: any) =>
          spec.local.name === "default"
            ? `${exportMember(namedTarget, spec.exported)} = ${defaultOf("m")};`
            : `${exportMember(namedTarget, spec.exported)} = ${exportMember("m", spec.local)};`,
        );
        const from = JSON.stringify(src);
        let statement = `const ${reexport} = function (m) { ${copies.join(" ")} }; ${reexport}(${importCall}(${from}));`;
        if (options.liveImports) {
          statement += ` typeof __liveImport === "function" && __liveImport(${from}, ${reexport}, 1);`;
        }
        replaceImport(node, statement);
      } else {
        // The place of the list means nothing in an ES module: it may stand
        // above the declaration of `a`, or above what gives `a` its value.
        lastEffect ??= lastEffectStart(ast.body);
        const lines: string[] = [];
        for (const s of node.specifiers) {
          const local = s.local.name;
          const assignment = `${exportMember(namedTarget, s.exported)} = ${local}`;
          if (changing.has(local) && topLevelFunctions.has(local)) {
            hoistedFunctionExports.push(`${liveExport(namedTarget, s.exported, local)};`);
            continue;
          }
          if (node.start > lastEffect) {
            lines.push(changing.has(local) ? liveExport(namedTarget, s.exported, local) : assignment);
            continue;
          }
          const isLive = isVariable(local) || changing.has(local);
          const statement = isLive ? liveExport(namedTarget, s.exported, local) : assignment;
          // reading it before its declaration throws
          const { kind, end } = bindings!.get(local) ?? { kind: "var", end: -1 };
          if (end > node.start && kind !== "function") replace(end, end, `;${statement};`);
          else lines.push(statement);
        }
        replace(node.start, node.end, lines.join("; ") + ";");
        // `function f() {}` ... `export { f }` (bundler output puts the list
        // last): hoist like `export function f` so a circular importer sees
        // f during the partial load (astro's create-manifest.js <->
        // assets/endpoint/config.js).
        for (const s of node.specifiers) {
          if (
            s.exported.type === "Identifier" &&
            topLevelFunctions.has(s.local.name) &&
            !changing.has(s.local.name)
          ) {
            hoistedFunctionExports.push(
              `${namedTarget}.${s.exported.name} = ${s.local.name};`,
            );
          }
        }
      }
    } else if (node.type === "ExportAllDeclaration") {
      const src = node.source.value;
      if (node.exported) {
        const name = node.exported.name || node.exported.value;
        replaceImport(node, `${namedTarget}[${JSON.stringify(name)}] = ${importCall}(${JSON.stringify(src)});`);
      } else {
        replaceImport(
          node,
          exportStarFrom(
            namedTarget,
            `${importCall}(${JSON.stringify(src)})`,
            options.liveImports ? JSON.stringify(src) : undefined,
          ) + ";",
        );
      }
    }
  }

  // `n++` becomes `__liveExport(n++, "n")`, and a loop that assigns `n`
  // starts its body with `__liveExport(0, "n")`. Where several go in one
  // place the last one pushed comes first (see applyPatches): what closes
  // before what opens, and `late` has an outer node before the ones in it.
  const opening: typeof patches = [];
  const closing: typeof patches = [];
  for (const { node, names } of late) {
    const exported = names.flatMap((name) => exportedAs.get(name)!.map((e) => JSON.stringify(e.name ?? e.value)));
    const { start, end } = node.body ?? node;
    if (node.body) {
      const calls = exported.map((name) => `__liveExport(0, ${name});`).join(" ");
      if (node.body.type === "BlockStatement") opening.push([start + 1, start + 1, calls]);
      else {
        opening.push([start, start, `{ ${calls} `]);
        closing.push([end, end, " }"]);
      }
    } else {
      // the space is for `return[a] = ...`
      opening.push([start, start, " " + "__liveExport(".repeat(exported.length)]);
      closing.push([end, end, exported.map((name) => `, ${name})`).join("")]);
    }
  }
  patches.push(...opening.reverse(), ...closing);
  if (lateImports.length > 0) {
    // behind the statement before it, so that its own line stays as it is
    const at = firstToRun > 0 ? ast.body[firstToRun - 1].end : 0;
    replace(at, at, `;${lateImports.join(" ")} `);
  }
  if (late.length > 0) {
    replace(0, 0, 'var __liveExport = typeof __liveImport === "function" ? __liveImport.exporter() : function (v) { return v; }; ');
  }

  // hoist exports.X = X for every `export function X` so circular consumers
  // see populated exports during a partial load. function decls are
  // value-hoisted, classes/let/const arent (TDZ) so they stay trailing. #56
  if (hoistedFunctionExports.length > 0) {
    replace(0, 0, hoistedFunctionExports.join(" ") + " ");
  }
}

function esmToCjsViaAst(code: string, options: ESMToCJSOptions): string {
  const ast = acorn.parse(code, {
    ecmaVersion: "latest",
    sourceType: "module",
  });
  const patches: Array<[number, number, string]> = [];
  collectEsmCjsPatches(ast as any, code, patches, options);

  return applyPatches(code, patches);
}

export function hasTopLevelAwait(code: string): boolean {
  if (!RE_AWAIT_QUICK.test(code)) return false;

  try {
    let ast: any;
    try {
      ast = acorn.parse(code, {
        ecmaVersion: "latest",
        sourceType: "script",
        allowAwaitOutsideFunction: true,
      });
    } catch {
      ast = acorn.parse(code, {
        ecmaVersion: "latest",
        sourceType: "module",
      });
    }

    let found = false;
    let insideAsync = 0;

    function walk(node: any): void {
      if (found || !node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child);
        return;
      }
      if (typeof node.type !== "string") return;

      const isAsyncFn =
        (node.type === "FunctionDeclaration" ||
          node.type === "FunctionExpression" ||
          node.type === "ArrowFunctionExpression") &&
        node.async;

      if (isAsyncFn) insideAsync++;
      if (node.type === "AwaitExpression" && insideAsync === 0) {
        found = true;
      }
      if (node.type === "ForOfStatement" && node.await && insideAsync === 0) {
        found = true;
      }
      if (!found) {
        for (const key in node) {
          if (key === "type" || key === "start" || key === "end") continue;
          const val = node[key];
          if (val && typeof val === "object") walk(val);
        }
      }
      if (isAsyncFn) insideAsync--;
    }

    walk(ast);
    return found;
  } catch {
    return RE_AWAIT_LOOKAHEAD.test(code);
  }
}

// true when `node` has a yield that belongs to the enclosing function
function containsYield(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsYield);
  if (node.type === "YieldExpression") return true;
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    return false;
  }
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end") continue;
    const val = node[key];
    if (val && typeof val === "object" && containsYield(val)) return true;
  }
  return false;
}

// Modes:
// - topLevelOnly: only top-level awaits are unwrapped, async functions stay native
// - full: every async function is de-asynced too (its body runs right away)
// - scoped: top-level awaits are unwrapped and every async function keeps
//   both bodies: called inside the sync scope (while a top-level await is
//   unwrapped, `await f()`) it runs de-asynced so the await settles on the
//   spot; called anywhere else it is still a native async function. The
//   second copy of the body moves the lines after it down: the one case
//   where a stack trace is off (a module with top-level await that is
//   required, which Node refuses)
export function stripTopLevelAwait(
  code: string,
  mode: "topLevelOnly" | "full" | "scoped" = "topLevelOnly",
): string {
  const scoped = mode === "scoped";
  if (mode !== "full" && !RE_AWAIT_QUICK.test(code)) return code;
  if (mode === "full" && !RE_AWAIT_QUICK.test(code) && !RE_ASYNC_QUICK.test(code)) return code;

  try {
    let ast: any;
    try {
      ast = acorn.parse(code, {
        ecmaVersion: "latest",
        sourceType: "script",
        allowAwaitOutsideFunction: true,
      });
    } catch {
      ast = acorn.parse(code, {
        ecmaVersion: "latest",
        sourceType: "module",
      });
    }

    const patches: Array<[number, number, string]> = [];
    let insideAsync = 0;

    function removeAsyncKeyword(node: any, patches: Array<[number, number, string]>): void {
      if (code.slice(node.start, node.start + 5) === "async") {
        let end = node.start + 5;
        while (end < code.length && (code[end] === " " || code[end] === "\t")) end++;
        patches.push([node.start, end, ""]);
      } else {
        const searchStart = Math.max(0, node.start - 30);
        const region = code.slice(searchStart, node.start);
        const asyncIdx = region.lastIndexOf("async");
        if (asyncIdx >= 0) {
          const absStart = searchStart + asyncIdx;
          let absEnd = absStart + 5;
          while (absEnd < code.length && (code[absEnd] === " " || code[absEnd] === "\t")) absEnd++;
          patches.push([absStart, absEnd, ""]);
        }
      }
    }

    function walk(node: any, patches: Array<[number, number, string]>, full: boolean) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child, patches, full);
        return;
      }
      if (typeof node.type !== "string") return;

      const isAsyncFn =
        (node.type === "FunctionDeclaration" ||
          node.type === "FunctionExpression" ||
          node.type === "ArrowFunctionExpression") &&
        node.async;

      if (scoped && !full && isAsyncFn && !node.generator) {
        // both bodies side by side: this body under the full transform, and
        // the original run as a native async arrow (which keeps this,
        // arguments and super); __asyncBody.pick calls one per call
        const body = node.body;
        const inner: Array<[number, number, string]> = [];
        walk(body, inner, true);
        const deAsynced = applyPatches(
          code.slice(body.start, body.end),
          inner.map(([s, e, r]): [number, number, string] => [s - body.start, e - body.start, r]),
        );
        const original = code.slice(body.start, body.end);
        patches.push([
          body.start,
          body.end,
          node.type === "ArrowFunctionExpression" && node.expression
            ? `__asyncBody.pick(() => (${deAsynced}), async () => (${original}))`
            : `{return __asyncBody.pick(() => ${deAsynced}, async () => ${original});}`,
        ]);
        removeAsyncKeyword(node, patches);
        // parameter defaults can hold async functions of their own
        walk(node.params, patches, full);
        return;
      }

      if (isAsyncFn) insideAsync++;

      if (full && isAsyncFn && !node.generator) {
        // the body runs right away (its awaits unwrapped below) and the
        // function still returns a promise, already settled with the
        // outcome: callers may .then() or .catch() it
        const body = node.body;
        if (node.type === "ArrowFunctionExpression" && node.expression) {
          patches.push([body.start, body.start, "__asyncBody(() => ("]);
          patches.push([body.end, body.end, "))"]);
        } else if (body && body.type === "BlockStatement") {
          patches.push([body.start + 1, body.start + 1, "return __asyncBody(() => {"]);
          patches.push([body.end - 1, body.end - 1, "});"]);
        }
        removeAsyncKeyword(node, patches);
      }

      if (node.type === "AwaitExpression") {
        if (full || insideAsync === 0) {
          let awaitEnd = node.start + 5;
          while (
            awaitEnd < node.argument.start &&
            (code[awaitEnd] === " " || code[awaitEnd] === "\t" || code[awaitEnd] === "\n" || code[awaitEnd] === "\r")
          ) {
            awaitEnd++;
          }
          // Thunk form: the whole argument (including any `.then` chains)
          // evaluates inside syncAwaitFn's scope, so chained promises
          // unwrap synchronously like the rest of the sync fast-paths.
          // An arrow can't contain `yield` (await inside an async
          // generator), so those keep the plain call form.
          const gap = code.slice(node.start, awaitEnd);
          if (containsYield(node.argument)) {
            patches.push([node.start, awaitEnd, keepLines(gap, "__syncAwait(")]);
            patches.push([node.end, node.end, ")"]);
          } else {
            patches.push([node.start, awaitEnd, keepLines(gap, "__syncAwaitFn(() => (")]);
            patches.push([node.end, node.end, "))"]);
          }
        }
      }

      if (node.type === "ForOfStatement" && node.await) {
        if (full || insideAsync === 0) {
          const forEnd = node.start + 3;
          const snippet = code.slice(forEnd, node.left.start);
          const awIdx = snippet.indexOf("await");
          if (awIdx >= 0) {
            const absStart = forEnd + awIdx;
            let absEnd = absStart + 5;
            while (absEnd < code.length && code[absEnd] === " ") absEnd++;
            patches.push([absStart, absEnd, ""]);
          }
        }
      }

      for (const key in node) {
        if (key === "type" || key === "start" || key === "end") continue;
        const val = node[key];
        if (val && typeof val === "object") walk(val, patches, full);
      }

      if (isAsyncFn) insideAsync--;
    }

    walk(ast, patches, mode === "full");

    return applyPatches(code, patches);
  } catch {
    if (mode === "full") {
      let out = code.replace(RE_AWAIT_LOOKAHEAD_G, removed);
      out = out.replace(RE_ASYNC_FN_G, removed);
      out = out.replace(RE_ASYNC_PAREN_G, removed);
      out = out.replace(RE_ASYNC_ARROW_G, removed);
      return out;
    }
    return code.replace(RE_AWAIT_LOOKAHEAD_G, removed);
  }
}

// for String.replace: takes the match out, leaving its line breaks
const removed = (match: string): string => keepLines(match, "");

function esmToCjsViaRegex(
  code: string,
  options: ESMToCJSOptions,
): string {
  let out = code;
  // `to` may use $1...$9; the line breaks of each match are kept
  const replace = (re: RegExp, to: string | ((match: string, ...groups: string[]) => string)): void => {
    out = out.replace(re, (match: string, ...groups: string[]) =>
      keepLines(
        match,
        typeof to === "string" ? to.replace(/\$(\d)/g, (_m, n) => groups[n - 1]) : to(match, ...groups),
      ),
    );
  };
  const exportTarget = options.exportTarget ?? "module.exports";
  const namedTarget = options.exportTarget ?? "exports";
  // strip TS type-only imports
  replace(RE_TYPE_IMPORT_BRACES, "");
  replace(RE_TYPE_IMPORT_DEFAULT, "");
  replace(RE_TYPE_IMPORT_STAR, "");
  // remove inline type specifiers from mixed imports
  replace(
    RE_MIXED_TYPE_IMPORT,
    (_m, specs: string, src: string) => {
      const kept = specs
        .split(",")
        .filter((s: string) => !RE_TYPE_SPEC.test(s))
        .map((s: string) => s.trim())
        .filter(Boolean);
      if (kept.length === 0) return "";
      const fixed = kept.join(", ").replace(RE_AS_RENAME, "$1: $2");
      return `const {${fixed}} = require("${src}");`;
    },
  );
  // strip TS type-only exports
  replace(RE_TYPE_EXPORT_FROM, "");
  replace(RE_TYPE_EXPORT, "");
  replace(RE_IMPORT_STAR, 'const $1 = require("$2");');
  replace(
    RE_IMPORT_DEFAULT_NAMED,
    (_m, def, named, src) => {
      const tmp = `__import_${def}`;
      const fixed = named.replace(RE_AS_RENAME, "$1: $2");
      return `const ${tmp} = require("${src}"); const ${def} = ${defaultOf(tmp)}; const {${fixed}} = ${tmp};`;
    },
  );
  replace(RE_IMPORT_DEFAULT, 'const $1 = require("$2");');
  replace(
    RE_IMPORT_NAMED,
    (_m, specs, src) => {
      const fixed = specs.replace(RE_AS_RENAME, "$1: $2");
      return `const {${fixed}} = require("${src}");`;
    },
  );
  replace(RE_IMPORT_SIDE_EFFECT, 'require("$1");');
  // export default
  replace(RE_EXPORT_DEFAULT_CLASS, `${exportTarget} = class $1`);
  replace(RE_EXPORT_DEFAULT_FN_NAMED, `${exportTarget} = function $1`);
  replace(RE_EXPORT_DEFAULT_FN_ANON, `${exportTarget} = function(`);
  replace(RE_EXPORT_DEFAULT, `${exportTarget} = `);
  // re-exports
  replace(RE_EXPORT_STAR_AS, `${namedTarget}.$1 = require("$2");`);
  replace(RE_EXPORT_STAR, (_m, src: string) => exportStarFrom(namedTarget, `require(${JSON.stringify(src)})`) + ";");
  replace(
    RE_EXPORT_NAMED_FROM,
    (_m, specs, src) => {
      const binds = specs
        .split(",")
        .map((s: string) => {
          const parts = s.trim().split(RE_AS_SPLIT);
          const local = parts[0].trim();
          const exported = parts.length > 1 ? parts[1].trim() : local;
          return `${namedTarget}.${exported} = require("${src}").${local}`;
        })
        .join("; ");
      return binds + ";";
    },
  );
  replace(
    RE_EXPORT_NAMED,
    (_m, specs) => {
      const binds = specs
        .split(",")
        .map((s: string) => {
          const parts = s.trim().split(RE_AS_SPLIT);
          const local = parts[0].trim();
          const exported = parts.length > 1 ? parts[1].trim() : local;
          return `${namedTarget}.${exported} = ${local}`;
        })
        .join("; ");
      return binds + ";";
    },
  );
  // named exports
  replace(RE_EXPORT_ASYNC_FN, `${namedTarget}.$1 = async function $1`);
  replace(RE_EXPORT_FN, `${namedTarget}.$1 = function $1`);
  replace(RE_EXPORT_CLASS, `${namedTarget}.$1 = class $1`);
  replace(RE_EXPORT_VAR, `${namedTarget}.$1 =`);
  return out;
}

// With import.meta and import() found by the lexer, the conversion only
// looks at top-level statements (imports, exports, top-level await), none of
// which can sit in a function body. This parser skips function bodies at
// the token level: every token is still read (only the tokenizer can tell a
// regex from a division), but no nodes are built for them, which is most of
// a module's code.
let _topLevelParser: typeof acorn.Parser | null = null;
export function topLevelParser(): typeof acorn.Parser {
  if (_topLevelParser) return _topLevelParser;
  const tt = acorn.tokTypes;
  const skipBodies = (Base: typeof acorn.Parser): typeof acorn.Parser =>
    class extends (Base as any) {
      parseFunctionBody(node: any, isArrowFunction: boolean, isMethod: boolean, forInit: unknown): void {
        const self = this as any;
        // an arrow's expression body: parsed as usual
        if (self.type !== tt.braceL) {
          super.parseFunctionBody(node, isArrowFunction, isMethod, forInit);
          return;
        }
        const body = self.startNode();
        let depth = 0;
        do {
          if (self.type === tt.braceL || self.type === tt.dollarBraceL) depth++;
          else if (self.type === tt.braceR) depth--;
          else if (self.type === tt.eof) self.unexpected();
          self.next();
        } while (depth > 0);
        body.body = [];
        node.body = self.finishNode(body, "BlockStatement");
        node.expression = false;
        self.exitScope();
      }
    } as unknown as typeof acorn.Parser;
  _topLevelParser = acorn.Parser.extend(skipBodies as never);
  return _topLevelParser;
}
