// Finds where a module assigns its exported variables after it has loaded,
// for live-bindings.ts.

import * as acorn from "acorn";

/** All names a pattern or identifier binds. */
export function extractBindingNames(pattern: any): string[] {
  switch (pattern?.type) {
    case "Identifier":
      return [pattern.name];
    case "ObjectPattern":
      return pattern.properties.flatMap((p: any) => extractBindingNames(p.type === "RestElement" ? p.argument : p.value));
    case "ArrayPattern":
      return pattern.elements.flatMap(extractBindingNames);
    case "AssignmentPattern":
      return extractBindingNames(pattern.left);
    case "RestElement":
      return extractBindingNames(pattern.argument);
  }
  return [];
}

/** An assignment (or a for-in/of loop that assigns) and the variables it changes. */
export interface LateAssignment {
  node: any;
  names: string[];
}

interface Scope {
  outer: Scope | null;
  /** the scope a `var` goes in */
  forVar: Scope;
  /** those of the names that it declares */
  declares: Set<string> | null;
}

/**
 * The assignments to the top-level variables `names` from inside functions,
 * and for those in `anywhere` also from outside them. `body` holds the
 * module's top-level statements; their function bodies may be left out (see
 * topLevelParser), so what matters is parsed again here.
 */
export function findLateAssignments(
  source: string,
  body: any[],
  names: Set<string>,
  anywhere: Set<string>,
): LateAssignment[] {
  const found: LateAssignment[] = [];
  for (const statement of statementsAssigning(source, body, names)) {
    let assignments: LateAssignment[];
    try {
      const code = source.slice(statement.start, statement.end);
      assignments = assignmentsIn(acorn.parse(code, { ecmaVersion: "latest", sourceType: "module" }), names, anywhere);
    } catch {
      // not worth failing for: the engine reports what is wrong with it
      continue;
    }
    for (const { node, names: assigned } of assignments) {
      const at = (n: any) => ({ type: n.type, start: n.start + statement.start, end: n.end + statement.start });
      found.push({ node: node.body ? { ...at(node), body: at(node.body) } : at(node), names: assigned });
    }
  }
  return found;
}

/** The statements where one of the names seems to be assigned, apart from its declaration. */
function statementsAssigning(source: string, body: any[], names: Set<string>): any[] {
  const places = possibleAssignments(source, names);
  if (places.length === 0) return [];
  for (const node of body) {
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const d of declaration.declarations) {
      const at = d.id.type === "Identifier" ? places.indexOf(d.id.start) : -1;
      if (at !== -1) places.splice(at, 1);
    }
  }
  places.sort((a, b) => a - b);
  const out: any[] = [];
  let i = 0;
  for (const at of places) {
    while (i < body.length && body[i].end <= at) i++;
    if (i === body.length) break;
    if (at >= body[i].start && out[out.length - 1] !== body[i]) out.push(body[i]);
  }
  return out;
}

const RE_LOOP_TARGET = /\bfor\s*(?:await\s*)?\(\s*(?!(?:var|let|const)\b)([^;=()]+?)\b(?:of|in)\b/g;

/**
 * Where one of the names stands that the text seems to assign. It may also
 * be another variable, or text in a string. This looks back from each `=`,
 * since most modules have none of their exports there, and a regular
 * expression with the names of each module took longer to compile than to run.
 */
function possibleAssignments(source: string, names: Set<string>): number[] {
  const places: number[] = [];
  const code = (at: number): number => source.charCodeAt(at);
  /** The name that ends at `end`. */
  const nameBefore = (end: number): number => {
    let start = end;
    while (start > 0 && isWord(code(start - 1))) start--;
    const before = code(start - 1);
    if (start < end && names.has(source.slice(start, end))) {
      // not `a.name` or `#name`, but `...name`
      if (before !== HASH && (before !== DOT || code(start - 2) === DOT)) places.push(start);
    }
    return start;
  };
  const namesIn = (start: number, end: number): void => {
    for (let at = end; at > start; at--) if (isWord(code(at - 1))) at = nameBefore(at);
  };

  for (let i = source.indexOf("="); i !== -1; i = source.indexOf("=", i + 1)) {
    const next = code(i + 1);
    if (next === EQUALS) {
      while (code(i + 1) === EQUALS) i++;
      continue;
    }
    if (next === GREATER) continue;
    let end = i;
    const operator = code(i - 1);
    if (operator === EXCLAMATION) continue;
    if ((operator === LESS || operator === GREATER) && code(i - 2) !== operator) continue;
    if (OPERATORS.has(operator)) while (code(end - 1) === operator) end--;
    end = skipBack(source, end);
    const last = code(end - 1);
    if (isWord(last)) nameBefore(end);
    else if (last === BRACKET_END || last === BRACE_END) {
      let start = end;
      let depth = 0;
      do {
        const c = code(--start);
        if (c === BRACKET_END || c === BRACE_END) depth++;
        else if (c === BRACKET || c === BRACE) depth--;
        else if (c === SEMICOLON) break;
      } while (depth > 0 && start > 0);
      namesIn(start, end);
    }
  }
  for (const operator of ["++", "--"]) {
    for (let i = source.indexOf(operator); i !== -1; i = source.indexOf(operator, i + 2)) {
      nameBefore(skipBack(source, i));
      let end = i + 2;
      while (isSpace(code(end)) || code(end) === PAREN) end++;
      const start = end;
      while (isWord(code(end))) end++;
      if (end > start) nameBefore(end);
    }
  }
  for (const loop of source.matchAll(RE_LOOP_TARGET)) {
    const start = loop.index + loop[0].indexOf("(");
    namesIn(start, start + loop[0].length);
  }
  return places;
}

const [EQUALS, GREATER, LESS, EXCLAMATION, HASH, DOT, SEMICOLON, PAREN, PAREN_END, BRACKET, BRACKET_END, BRACE, BRACE_END] =
  [..."=><!#.;()[]{}"].map((c) => c.charCodeAt(0));
const OPERATORS = new Set([..."+-*/%&|^?<>"].map((c) => c.charCodeAt(0)));

const isSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);
/** Part of a name; also all of Unicode's letters. */
const isWord = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 36 || c === 95 || c > 127;

/** Back over spaces, and the end of `(name) = ...`. */
function skipBack(source: string, at: number): number {
  while (at > 0 && (isSpace(source.charCodeAt(at - 1)) || source.charCodeAt(at - 1) === PAREN_END)) at--;
  return at;
}

function assignmentsIn(ast: any, names: Set<string>, anywhere: Set<string>): LateAssignment[] {
  const found: Array<LateAssignment & { scope: Scope }> = [];
  const top: Scope = { outer: null, forVar: null as never, declares: null };
  top.forVar = top;

  const declare = (scope: Scope, pattern: any): void => {
    // the module's own variables
    if (scope === top) return;
    for (const name of extractBindingNames(pattern)) {
      if (names.has(name)) (scope.declares ??= new Set()).add(name);
    }
  };

  const walk = (node: any, scope: Scope): void => {
    switch (node.type) {
      case "Identifier":
      case "Literal":
        return;
      case "FunctionDeclaration":
      case "ClassDeclaration":
        if (node.id) declare(scope, node.id);
        break;
      case "VariableDeclaration":
        for (const d of node.declarations) declare(node.kind === "var" ? scope.forVar : scope, d.id);
        break;
    }
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      // these run later too, or for each instance
      case "PropertyDefinition":
      case "StaticBlock":
        scope = { outer: scope, forVar: null as never, declares: null };
        scope.forVar = scope;
        if (node.type === "FunctionExpression" && node.id) declare(scope, node.id);
        for (const param of node.params ?? []) declare(scope, param);
        break;
      case "BlockStatement":
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "SwitchStatement":
      case "CatchClause":
        scope = { outer: scope, forVar: scope.forVar, declares: null };
        if (node.type === "CatchClause" && node.param) declare(scope, node.param);
        break;
    }
    const candidates = scope.forVar === top ? anywhere : names;
    if (candidates.size > 0) {
      const isLoop = node.type === "ForInStatement" || node.type === "ForOfStatement";
      const target =
        node.type === "AssignmentExpression" ? node.left
        : node.type === "UpdateExpression" ? node.argument
        : isLoop && node.left.type !== "VariableDeclaration" ? node.left
        : null;
      const assigned = extractBindingNames(target).filter((name) => candidates.has(name));
      if (assigned.length > 0) found.push({ node, names: [...new Set(assigned)], scope });
    }
    for (const key in node) {
      const value = node[key];
      if (value === null || typeof value !== "object") continue;
      if (Array.isArray(value)) {
        for (const child of value) if (child !== null && typeof child === "object") walk(child, scope);
      } else if (typeof value.type === "string") walk(value, scope);
    }
  };
  for (const node of ast.body) walk(node, top);

  // a declaration may come after the assignment, so this has to wait
  const isShadowed = (name: string, scope: Scope | null): boolean => {
    for (; scope; scope = scope.outer) if (scope.declares?.has(name)) return true;
    return false;
  };
  return found
    .map(({ node, names, scope }) => ({ node, names: names.filter((name) => !isShadowed(name, scope)) }))
    .filter((a) => a.names.length > 0);
}
