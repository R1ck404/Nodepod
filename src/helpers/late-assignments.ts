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
 * The assignments to the top-level variables `names` from inside functions.
 * `body` holds the module's top-level statements; their function bodies may
 * be left out (see topLevelParser), so what matters is parsed again here.
 */
export function findLateAssignments(source: string, body: any[], names: Set<string>): LateAssignment[] {
  const found: LateAssignment[] = [];
  for (const statement of statementsAssigning(source, body, names)) {
    let assignments: LateAssignment[];
    try {
      const code = source.slice(statement.start, statement.end);
      assignments = assignmentsIn(acorn.parse(code, { ecmaVersion: "latest", sourceType: "module" }), names);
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
  const declarations = new Set<number>();
  for (const node of body) {
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const d of declaration.declarations) if (d.id.type === "Identifier") declarations.add(d.id.start);
  }
  const name = `(?:${[...names].map((n) => n.replace(/\$/g, "\\$&")).join("|")})(?![\\w$])`;
  const assignment = new RegExp(
    // name = ..., name += ..., name++, for (name of ...), [name] = ..., ({ name } = ...)
    `(?<![\\w$.#])${name}(?=\\s*(?:=(?![=>])|(?:[-+*/%&|^]|\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?)=|\\+\\+|--|(?:of|in)\\b|[^;(){}=]*[\\]}]\\s*=(?![=>])))` +
      `|(?:\\+\\+|--)\\s*${name}`,
    "g",
  );
  const out: any[] = [];
  let i = 0;
  while (assignment.test(source)) {
    const at = assignment.lastIndex - 1;
    while (i < body.length && body[i].end <= at) i++;
    if (i === body.length) break;
    if (at < body[i].start) continue;
    const isDeclaration = declarations.size > 0 && declarations.has(wordStart(source, at));
    if (isDeclaration) continue;
    out.push(body[i]);
    // one is enough
    assignment.lastIndex = body[i].end;
  }
  return out;
}

function wordStart(source: string, at: number): number {
  while (at > 0 && /[\w$]/.test(source[at - 1])) at--;
  return at;
}

function assignmentsIn(ast: any, names: Set<string>): LateAssignment[] {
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
    if (scope.forVar !== top) {
      const isLoop = node.type === "ForInStatement" || node.type === "ForOfStatement";
      const target =
        node.type === "AssignmentExpression" ? node.left
        : node.type === "UpdateExpression" ? node.argument
        : isLoop && node.left.type !== "VariableDeclaration" ? node.left
        : null;
      const assigned = extractBindingNames(target).filter((name) => names.has(name));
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
