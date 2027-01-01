// Fast TypeScript → JS stripping for the sync module loader.
// Same cost class as the previous regex stripper, plus a linear scan that
// removes call-site generics like `readJson<{ value?: string | null }>()`.
//
// What is removed leaves its line breaks, so every statement stays on its
// line and stack traces name the right one. The patterns below match within
// a line where they can (`[^\S\n]*`), and start at most once per run of white
// space (`(?<!\s)`): the runs of empty lines this leaves would cost them
// quadratic time otherwise.

import { countLineBreaks, keepLines } from "./helpers/keep-lines.js";

/** For String.replace: takes the match out. */
const removed = (match: string): string => keepLines(match, "");

/**
 * For String.replace, where the match may end in a captured `(` or `=>`: takes
 * out all but that. The line breaks go after it, since `async (` and `) =>`
 * can't have one inside.
 */
const removedBefore = (match: string, tail: string | undefined): string => keepLines(match, tail ?? "");

export function isTypeScriptFile(filename: string): boolean {
  const clean = filename.split("?")[0];
  if (
    clean.endsWith(".ts") ||
    clean.endsWith(".tsx") ||
    clean.endsWith(".mts") ||
    clean.endsWith(".cts")
  ) {
    return true;
  }
  if (filename.includes("lang.ts") || filename.includes("lang=ts")) return true;
  return false;
}

/** Apply a regex replace only outside strings, templates, comments and regexes. */
function replaceOutsideLiterals(source: string, re: RegExp, replacement: string): string {
  let out = "";
  let last = 0;
  for (let i = 0; i < source.length; ) {
    let end = skipLiteral(source, i);
    if (end === i) end = skipRegex(source, i);
    if (end === i) {
      i++;
      continue;
    }
    out += source.slice(last, i).replace(re, replacement) + source.slice(i, end);
    last = i = end;
  }
  return out + source.slice(last).replace(re, replacement);
}

/** The index after the string, template or comment starting at i, or i when none does. */
function skipLiteral(s: string, i: number): number {
  const c = s[i];
  if (c === "/") {
    if (s[i + 1] === "/") {
      const end = s.indexOf("\n", i);
      return end === -1 ? s.length : end;
    }
    if (s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      return end === -1 ? s.length : end + 2;
    }
    return i;
  }
  if (c !== '"' && c !== "'" && c !== "`") return i;
  for (let k = i + 1; k < s.length; k++) {
    if (s[k] === "\\") k++;
    else if (s[k] === c) return k + 1;
    else if (c === "`" && s[k] === "$" && s[k + 1] === "{") k = skipBalanced(s, k + 1) - 1;
  }
  return s.length;
}

/** The index after white space and comments from i on. */
function skipSpace(s: string, i: number): number {
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    const next = s[i] === "/" ? skipLiteral(s, i) : i;
    if (next === i) return i;
    i = next;
  }
}

/** The index after the bracket closing the one at i; the end of s when none does. */
function skipBalanced(s: string, i: number): number {
  const angle = s[i] === "<";
  let depth = 0;
  for (; i < s.length; ) {
    const c = s[i];
    const literal = skipLiteral(s, i);
    if (literal !== i) {
      i = literal;
      continue;
    }
    if (c === "{" || c === "(" || c === "[" || (angle && c === "<")) depth++;
    else if (c === "}" || c === ")" || c === "]" || (angle && c === ">" && s[i - 1] !== "=")) {
      if (--depth === 0) return i + 1;
    }
    i++;
  }
  return s.length;
}

const TYPE_PREFIX = /(?:keyof|typeof|readonly|unique|infer|asserts|abstract|new)(?=[\s({[<])/y;
const TYPE_NAME = /[A-Za-z_$][\w$]*/y;
const TYPE_NUMBER = /-?\d[\w.]*/y;
const TYPE_IS = /[ \t]+is\s/y;
const TYPE_EXTENDS = /\s+extends\s/y;

function matchAt(re: RegExp, s: string, i: number): number {
  re.lastIndex = i;
  return re.test(s) ? re.lastIndex : -1;
}

/** The index after the type starting at i, or -1 when there is none. */
function typeEnd(s: string, i: number): number {
  i = skipSpace(s, i);
  if (s[i] === "|" || s[i] === "&") i++;
  for (;;) {
    i = skipSpace(s, i);
    for (let next; (next = matchAt(TYPE_PREFIX, s, i)) !== -1; ) i = skipSpace(s, next);
    // a generic function type: <T>(value: T) => T
    if (s[i] === "<") i = skipSpace(s, skipBalanced(s, i));
    const c = s[i];
    let end = -1;
    if (c === "(") {
      end = skipBalanced(s, i);
      const arrow = skipSpace(s, end);
      if (s.startsWith("=>", arrow)) return typeEnd(s, arrow + 2);
    } else if (c === "{" || c === "[") {
      end = skipBalanced(s, i);
    } else if (c === '"' || c === "'" || c === "`") {
      end = skipLiteral(s, i);
    } else {
      end = matchAt(TYPE_NAME, s, i);
      if (end === -1) end = matchAt(TYPE_NUMBER, s, i);
      // typeof import("./x")
      else if (s.slice(i, end) === "import" && s[end] === "(") end = skipBalanced(s, end);
    }
    if (end === -1) return -1;
    // Name.Name, Name<...>, Name[...]: on the same line, as in TypeScript
    for (;;) {
      if (s[end] === "." && matchAt(TYPE_NAME, s, end + 1) !== -1) end = matchAt(TYPE_NAME, s, end + 1);
      else if (s[end] === "[" || s[end] === "<") end = skipBalanced(s, end);
      else break;
    }
    const is = matchAt(TYPE_IS, s, end);
    if (is !== -1) return typeEnd(s, is);
    const next = skipSpace(s, end);
    if ((s[next] === "|" || s[next] === "&") && s[next + 1] !== s[next] && s[next + 1] !== "=") {
      i = next + 1;
      continue;
    }
    // T extends U ? X : Y
    const bound = matchAt(TYPE_EXTENDS, s, end);
    if (bound !== -1) {
      const question = skipSpace(s, typeEnd(s, bound));
      const colon = s[question] === "?" ? skipSpace(s, typeEnd(s, question + 1)) : -1;
      if (colon !== -1 && s[colon] === ":") return typeEnd(s, colon + 1);
    }
    return end;
  }
}

// an import or export clause, whose `as` renames (its groups: a default
// binding, and the named ones)
const MODULE_CLAUSE = /(?:import|export)\s*(?:type\s+)?([\w$]+\s*,\s*)?(?:(\{[^}]*\})|\*\s*(?:as\s+[\w$]+)?)/y;
// `type Name` or `type Name as Other` among the names of a clause
const TYPE_SPECIFIER = /(?<=[{,]\s*)type\s+(?!as\s*[,}])[\w$]+(?:\s+as\s+[\w$]+)?\s*(?:,|(?=\}))/g;
const FROM_CLAUSE = /\s*from\s*(?:"[^"\n]*"|'[^'\n]*')[ \t]*;?/y;

/** An import or export clause without its inline type names. */
function stripTypeSpecifiers(source: string, start: number): { end: number; code: string } | null {
  MODULE_CLAUSE.lastIndex = start;
  const clause = MODULE_CLAUSE.exec(source);
  if (!clause) return null;
  const end = MODULE_CLAUSE.lastIndex;
  const names = clause[2];
  if (!names || !/\btype\s/.test(names)) return { end, code: clause[0] };
  const values = names.replace(TYPE_SPECIFIER, removed);
  // nothing but types: the module isn't loaded for them
  if (!clause[1] && values !== names && /^\{\s*\}$/.test(values)) {
    const whole = matchAt(FROM_CLAUSE, source, end);
    if (whole !== -1) return { end: whole, code: removed(source.slice(start, whole)) };
  }
  return { end, code: clause[0].slice(0, -names.length) + values };
}
// what a regular expression literal can follow (a division follows a value)
const BEFORE_REGEX = /(?:^|[=(,:;[!&|?{}+\-*%~^<>\n]|\b(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield))[ \t]*$/;
const REGEX_LITERAL = /\/(?![*/])(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;

/** The index after the regular expression literal starting at i, or i when none does. */
function skipRegex(s: string, i: number): number {
  if (s[i] !== "/" || !BEFORE_REGEX.test(s.slice(Math.max(0, i - 20), i))) return i;
  const end = matchAt(REGEX_LITERAL, s, i);
  return end === -1 ? i : end;
}

/**
 * Strip `value as Type` and `value satisfies Type`, in template substitutions
 * too, and the inline types of import and export clauses.
 */
function stripAssertions(source: string): string {
  if (!/\s(?:as|satisfies)\b|[{,]\s*type\s/.test(source)) return source;
  let out = "";
  let last = 0;
  // open braces per template substitution the scan is in
  const templates: number[] = [];
  const n = source.length;
  // from after an opening ` or a closing } to after the next ${ or the end
  const skipTemplateText = (i: number): number => {
    for (; i < n; i++) {
      if (source[i] === "\\") i++;
      else if (source[i] === "`") return i + 1;
      else if (source[i] === "$" && source[i + 1] === "{") {
        templates.push(0);
        return i + 2;
      }
    }
    return n;
  };
  for (let i = 0; i < n; ) {
    const c = source[i];
    if (c === "`") {
      i = skipTemplateText(i + 1);
      continue;
    }
    if (c === "{" && templates.length) templates[templates.length - 1]++;
    if (c === "}" && templates.length && templates[templates.length - 1]-- === 0) {
      templates.pop();
      i = skipTemplateText(i + 1);
      continue;
    }
    let literal = skipLiteral(source, i);
    if (literal === i) literal = skipRegex(source, i);
    if (literal !== i) {
      i = literal;
      continue;
    }
    if (!/[\w$]/.test(c)) {
      i++;
      continue;
    }
    let wordEnd = i + 1;
    while (wordEnd < n && /[\w$]/.test(source[wordEnd])) wordEnd++;
    const word = source.slice(i, wordEnd);
    if ((word === "import" || word === "export") && source[i - 1] !== ".") {
      const clause = stripTypeSpecifiers(source, i);
      if (clause) {
        out += source.slice(last, i) + clause.code;
        last = i = clause.end;
      } else {
        i = wordEnd;
      }
      continue;
    }
    // after a value, on its line: `{ as: "div" }` or a variable named as isn't one
    if ((word === "as" || word === "satisfies") && /\s/.test(source[i - 1] ?? "")) {
      let start = i;
      while (start > 0 && /\s/.test(source[start - 1])) start--;
      const end = /[\w$)\]}"'`>!]/.test(source[start - 1] ?? "") ? typeEnd(source, wordEnd) : -1;
      if (end !== -1) {
        out += source.slice(last, start) + removed(source.slice(start, end));
        last = i = end;
        continue;
      }
    }
    i = wordEnd;
  }
  return last === 0 ? source : out + source.slice(last);
}

/** Remove `type` / `export type` aliases, including multiline `{ ... }` bodies. */
function stripTypeAliases(source: string): string {
  const re = /^[ \t]*(?:export\s+)?type\s+[A-Za-z_$][\w$]*(?:\s*<[^>]*>)?\s*=\s*/gm;
  let out = "";
  let last = 0;
  for (let m; (m = re.exec(source)) !== null; ) {
    let end = typeEnd(source, m.index + m[0].length);
    // the alias ends with a ; or its line; anything else is a type typeEnd
    // doesn't know, which goes up to the next ;
    const rest = end === -1 ? null : /^[ \t]*(?:;|(?=\r?\n|$|\/[/*]|\}))/.exec(source.slice(end, end + 200));
    if (rest) {
      end += rest[0].length;
    } else {
      for (end = m.index + m[0].length; end < source.length && source[end] !== ";"; ) {
        const literal = skipLiteral(source, end);
        if (literal !== end) end = literal;
        else if (/[{([]/.test(source[end])) end = skipBalanced(source, end);
        else end++;
      }
      end = Math.min(end + 1, source.length);
    }
    out += source.slice(last, m.index) + removed(source.slice(m.index, end));
    last = re.lastIndex = end;
  }
  return out + source.slice(last);
}

/**
 * Strip `<...>` type-argument lists after identifiers / `>` / `)`.
 * Handles nested `<>` and `{}` so object types with `?:` are removed.
 */
function stripTypeArguments(source: string): string {
  const n = source.length;
  let out = "";
  let i = 0;

  while (i < n) {
    if (source.charCodeAt(i) !== 60 /* < */) {
      out += source[i];
      i++;
      continue;
    }

    const next = i + 1 < n ? source.charCodeAt(i + 1) : 0;
    if (next === 61 /* = */ || next === 60 /* < */) {
      out += source[i];
      i++;
      continue;
    }

    let j = i - 1;
    while (j >= 0 && /\s/.test(source[j])) j--;
    const prev = j >= 0 ? source[j] : "";
    if (!/[\w$)>]/.test(prev)) {
      out += source[i];
      i++;
      continue;
    }

    let depthAngle = 0;
    let depthBrace = 0;
    let depthBracket = 0;
    let depthParen = 0;
    let k = i;
    let inStr: '"' | "'" | "`" | null = null;
    let closed = false;

    for (; k < n; k++) {
      const c = source[k];
      if (inStr) {
        if (c === "\\") {
          k++;
          continue;
        }
        if (c === inStr) inStr = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        inStr = c;
        continue;
      }
      if (c === "{") {
        depthBrace++;
        continue;
      }
      if (c === "}") {
        if (depthBrace) depthBrace--;
        continue;
      }
      if (c === "[") {
        depthBracket++;
        continue;
      }
      if (c === "]") {
        if (depthBracket) depthBracket--;
        continue;
      }
      if (c === "(") {
        depthParen++;
        continue;
      }
      if (c === ")") {
        if (depthParen) depthParen--;
        continue;
      }
      if (depthBrace || depthBracket || depthParen) continue;

      if (c === "<") {
        depthAngle++;
        continue;
      }
      if (c === ">") {
        depthAngle--;
        if (depthAngle === 0) {
          closed = true;
          k++;
          break;
        }
      }
    }

    if (!closed) {
      out += source[i];
      i++;
      continue;
    }

    const inner = source.slice(i + 1, k - 1);
    const after = k < n ? source[k] : "";

    // Reject value comparisons: `a < b && b > c`
    if (/&&|\|\||\+\+|--/.test(inner) || /^\s*\d/.test(inner)) {
      out += source[i];
      i++;
      continue;
    }

    const looksLikeType =
      /[{?:|=|]/.test(inner) ||
      /\[/.test(inner) ||
      /^\s*(?:readonly\s+|keyof\s+|typeof\s+|infer\s+)?(?:[A-Za-z_$]|string|number|boolean|any|unknown|never|void|object|bigint|null|undefined|['"`])/.test(
        inner,
      );

    const afterOk =
      after === "" ||
      /[\s(),.;:?\[\]|&!]/.test(after) ||
      after === "`" ||
      after === "'" ||
      after === '"';

    if (looksLikeType && afterOk) {
      const breaks = countLineBreaks(source.slice(i, k));
      i = k;
      if (breaks > 0) {
        // see removedBefore
        const tail = /^(?:\(|\s*=>)/.exec(source.slice(k, k + 200))?.[0] ?? "";
        out += tail + "\n".repeat(breaks);
        i += tail.length;
      }
      continue;
    }

    out += source[i];
    i++;
  }

  return out;
}

/** The 40 characters before `offset`, not counting line breaks. */
function textBefore(source: string, offset: number): string {
  let start = offset;
  for (let n = 0; start > 0 && n < 40; ) if (source.charCodeAt(--start) !== 10) n++;
  return source.slice(start, offset);
}

const NAMED_TYPE =
  "(?:[A-Z][\\w.$]*|string|number|boolean|void|any|never|unknown|null|undefined|object|bigint)";

export function stripTypeScript(
  source: string,
  _filename: string = "module.ts",
): string {
  let s = source;

  s = s.replace(
    /^[^\S\n]*declare\s+(module|namespace|global)\s+[^{]*\{[^}]*(?:\{[^}]*\}[^}]*)*\}/gm,
    removed,
  );
  s = s.replace(
    /^[^\S\n]*declare\s+(?:const|let|var|function|class|enum|type|interface)\s+[^;\n]+[;\n]/gm,
    removed,
  );

  s = s.replace(
    /^[^\S\n]*(?:export\s+)?interface\s+\w+(?:\s+extends\s+[^{]+)?\s*\{[^}]*(?:\{[^}]*\}[^}]*)*\}/gm,
    removed,
  );

  s = stripTypeAliases(s);

  s = s.replace(
    /^[^\S\n]*export\s+type\s*\{[^}]*\}\s*(?:from\s*['"][^'"]*['"])?\s*;?/gm,
    removed,
  );
  s = s.replace(
    /^[^\S\n]*import\s+type\s+(?:\{[^}]*\}|\w+)\s*(?:from\s*['"][^'"]*['"])?\s*;?/gm,
    removed,
  );

  s = stripAssertions(s);

  // Optional binding before type: `opts?: T` → `opts: T` (not in `/^https?:/`)
  s = replaceOutsideLiterals(s, /(\w)\?(\s*:)/g, "$1$2");

  s = s.replace(
    /(function\s+\w+|(?:const|let|var)\s+\w+\s*=\s*(?:async\s+)?(?:function\s*)?)\s*<[^(]*?>\s*\(/g,
    (match, head) => keepLines(match, `${head}(`),
  );

  // Call-site / instantiation generics (incl. `{ value?: ... }` and `T = unknown`)
  s = stripTypeArguments(s);

  // Named utility generics leftover
  s = s.replace(
    /(?<!=)<(?:string|number|boolean|any|unknown|never|void|object|bigint|Record|Partial|Required|Readonly|Pick|Omit|Extract|Exclude|Array|Promise|Set|Map)\b[^>]*>(\(|\s*=>)?/g,
    removedBefore,
  );

  // `: Type` / `: Type[]` / unions in signature contexts
  const colonTypeRe = new RegExp(
    String.raw`:\s*(?:readonly\s+)?${NAMED_TYPE}(?:\s*\|\s*${NAMED_TYPE})*(?:\s*\[\])*(\s*=>)?`,
    "g",
  );
  const isTypeAnnotationSite = (before: string) =>
    /[,(]\s*(?:\.\.\.)?\w+\s*$/.test(before) ||
    /\)\s*$/.test(before) ||
    /\(\s*(?:\.\.\.)?\w+\s*$/.test(before) ||
    /\b(?:const|let|var)\s+\w+$/.test(before);

  s = s.replace(colonTypeRe, (match, tail, offset) => {
    return isTypeAnnotationSite(textBefore(s, offset)) ? removedBefore(match, tail) : match;
  });

  // Object inline type annotations: `x: { a?: string }`
  // Do NOT strip value object literals: `params: { rowId: "row1" }`
  s = s.replace(
    /:\s*\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}(\s*=>)?/g,
    (match, tail, offset) => {
      if (!isTypeAnnotationSite(textBefore(s, offset))) return match;
      if (/:\s*(?:['"`]|\d|true|false|null|\[)/.test(match)) return match;
      return removedBefore(match, tail);
    },
  );

  s = s.replace(/(\w)!\./g, "$1.");
  s = s.replace(/(\w)!\)/g, "$1)");
  s = s.replace(/(\w)!\,/g, "$1,");
  s = s.replace(/(\w)!;/g, "$1;");
  s = s.replace(/(\w)!$/gm, "$1");

  s = s.replace(
    /^[^\S\n]*(?:export\s+)?(?:const\s+)?enum\s+(\w+)\s*\{([^}]*)\}/gm,
    (match, name, body) => {
      const entries = body
        .split(",")
        .map((e: string) => e.trim())
        .filter(Boolean);
      const obj: string[] = [];
      let autoVal = 0;
      for (const entry of entries) {
        const eqIdx = entry.indexOf("=");
        if (eqIdx !== -1) {
          const key = entry.slice(0, eqIdx).trim();
          const val = entry.slice(eqIdx + 1).trim();
          obj.push(`${JSON.stringify(key)}: ${val}`);
          const numVal = Number(val);
          if (!isNaN(numVal)) autoVal = numVal + 1;
        } else {
          obj.push(`${JSON.stringify(entry)}: ${autoVal}`);
          autoVal++;
        }
      }
      return keepLines(match, `var ${name} = {${obj.join(", ")}};`);
    },
  );

  s = s.replace(
    /^[^\S\n]*(?:(public|private|protected)\s+)?readonly\s+/gm,
    (match, modifier) => `${removed(match)}${modifier ?? ""} `,
  );
  s = s.replace(/\b(public|private|protected)\s+(?=\w+[\s,):])/g, removed);
  s = s.replace(/\babstract\s+(class|extends)/g, keepLines);
  s = s.replace(/\bimplements\s+[\w.,\s<>]+(?=\s*\{)/g, removed);
  s = s.replace(/\boverride\s+(?=\w)/g, removed);
  s = s.replace(/\baccessor\s+/g, removed);

  return s;
}
