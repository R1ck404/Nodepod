// TypeScript to JavaScript, for the synchronous module loader.
//
// One pass of a parser that builds nothing: no tree, no tokens. It follows the
// grammar only to know where the types are, and records what to take out. That
// keeps it faster than a general transformer, in particular in a process that
// has just started and compiles a few files (see the bench).
//
// Types turn into spaces, so every statement keeps its line and column and
// stack traces name the right ones. A few things are more than types and get
// code in their place, on the same lines: enums, namespaces, parameter
// properties, `import x = ...` and `export = ...`.
//
// JSX stays. So do decorators and imports of names that turn out to be types.

const enum T {
  End,
  /** any word; `word` says which, for those that matter here */
  Name,
  Number,
  String,
  Private,
  Template,
  ParenL,
  ParenR,
  BracketL,
  BracketR,
  BraceL,
  BraceR,
  Comma,
  Semi,
  Colon,
  Question,
  QuestionDot,
  Dot,
  Ellipsis,
  Arrow,
  Equals,
  Less,
  Bang,
  At,
  Slash,
  Star,
  /** + or - */
  Sign,
  /** ++ or -- */
  Update,
  Tilde,
  /** a binary or assignment operator that has no other role */
  Operator,
  Unknown,
}

const enum W {
  None,
  Abstract,
  Accessor,
  As,
  Async,
  Await,
  Break,
  Case,
  Catch,
  Class,
  Const,
  Continue,
  Declare,
  Default,
  Delete,
  Do,
  Else,
  Enum,
  Export,
  Extends,
  Finally,
  For,
  Function,
  Get,
  If,
  Implements,
  Import,
  In,
  Instanceof,
  Interface,
  Let,
  Module,
  Namespace,
  New,
  Override,
  Private,
  Protected,
  Public,
  Readonly,
  Return,
  Satisfies,
  Set,
  Static,
  Switch,
  This,
  Throw,
  Try,
  Type,
  Typeof,
  Using,
  Var,
  Void,
  While,
  With,
  Yield,
}

const WORDS: Array<[string, W]> = [
  ["abstract", W.Abstract], ["accessor", W.Accessor], ["as", W.As], ["async", W.Async],
  ["await", W.Await], ["break", W.Break], ["case", W.Case], ["catch", W.Catch],
  ["class", W.Class], ["const", W.Const], ["continue", W.Continue], ["declare", W.Declare],
  ["default", W.Default], ["delete", W.Delete], ["do", W.Do], ["else", W.Else],
  ["enum", W.Enum], ["export", W.Export], ["extends", W.Extends], ["finally", W.Finally],
  ["for", W.For], ["function", W.Function], ["get", W.Get], ["if", W.If],
  ["implements", W.Implements], ["import", W.Import], ["in", W.In], ["instanceof", W.Instanceof],
  ["interface", W.Interface], ["let", W.Let], ["module", W.Module], ["namespace", W.Namespace],
  ["new", W.New], ["override", W.Override], ["private", W.Private], ["protected", W.Protected],
  ["public", W.Public], ["readonly", W.Readonly], ["return", W.Return], ["satisfies", W.Satisfies],
  ["set", W.Set], ["static", W.Static], ["switch", W.Switch], ["this", W.This],
  ["throw", W.Throw], ["try", W.Try], ["type", W.Type], ["typeof", W.Typeof],
  ["using", W.Using], ["var", W.Var], ["void", W.Void], ["while", W.While],
  ["with", W.With], ["yield", W.Yield],
];

// The words by their first letter and length, at most three to a slot.
const WORD_SLOTS: Array<Array<[string, W]> | undefined> = new Array(26 * 16);
for (const entry of WORDS) {
  const slot = (entry[0].charCodeAt(0) - 97) * 16 + entry[0].length;
  (WORD_SLOTS[slot] ??= []).push(entry);
}

// What a character below 128 is part of: 1 a word (digits too), 2 white space.
const CHARS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 36 || c === 95) CHARS[c] = 1;
  else if (c === 32 || (c >= 9 && c <= 13)) CHARS[c] = 2;
}
CHARS[92] = 1; // a \u escape

const isWideSpace = (c: number): boolean =>
  c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x3000 ||
  c === 0x1680 || c === 0x205f || (c >= 0x2000 && c <= 0x200a);

const isWordPart = (c: number): boolean => (c < 128 ? CHARS[c] === 1 : c >= 128 && !isWideSpace(c));
const isWordStart = (c: number): boolean => isWordPart(c) && !(c >= 48 && c <= 57);

/** Thrown where the source isn't TypeScript this parser knows. */
const STOP = new Error("not TypeScript");

// The parser's state. Nothing here runs twice at a time.
let src = "";
let size = 0;
let jsx = false;
// the current token, and where the one before it ended
let token: T = T.End;
let word: W = W.None;
let start = 0;
let end = 0;
let lastEnd = 0;
/** a line break comes before the token */
let newline = false;
/** a `:` after `(a)` may belong to `b ? (a) : c` or `case (a):` */
let colonIsTaken = false;
/** where `a ? (b) : c =>` turned out not to start an arrow function */
const notArrows = new Set<number>();
// no `<` between these has its `>`
let openFrom = 0;
let openTo = 0;
/** skipSpace() met a line break */
let spaceBreaks = false;
// the edits, in order of position: from, to, and the new text (null: blank)
const editFrom: number[] = [];
const editTo: number[] = [];
const editText: Array<string | null> = [];
let edits = 0;
/** the object of the namespace the statement is in, "" for none */
let namespaceObject = "";
/** that namespace's own name, with those around it: "A.B." */
let namespacePath = "";
/** the names a declaration adds, when something asks for them */
let declared: string[] | null = null;
/** the functions, classes, enums and namespaces of the block the statement is in */
let blockNames: Set<string> | null = null;
/** the values of the module's top level; blockNames there */
let topNames = new Set<string>();
/** the types of the top level, and those imported as such */
const typeNames: string[] = [];
// the exports of a local name, which go when it turns out to be a type:
// the name, the edit that is there for it, and where that ends then
const exportNames: string[] = [];
const exportEdits: number[] = [];
const exportEnds: number[] = [];
/** what the enums and namespaces so far hold, by name with that of the namespaces around it */
const members = new Map<string, string[]>();
/** makes a name that isn't in the source, "" until one is needed */
let suffix = "";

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

/**
 * The source without its types. Where it isn't valid TypeScript, the rest is
 * left as it is: what runs or checks the code reports the error, on its line.
 */
export function stripTypeScript(source: string, filename: string = "module.ts"): string {
  src = source;
  size = source.length;
  jsx = filename.split("?")[0].endsWith(".tsx") || /lang[.=]tsx/.test(filename);
  edits = 0;
  colonIsTaken = false;
  namespaceObject = namespacePath = suffix = "";
  declared = null;
  blockNames = topNames = new Set();
  typeNames.length = exportNames.length = 0;
  members.clear();
  notArrows.clear();
  openTo = 0;
  end = source.startsWith("#!") ? lineEnd(0) : 0;
  try {
    next();
    while (token !== T.End) statement();
    dropTypeExports();
  } catch (err) {
    // too many nested expressions for the stack is the source's problem too
    if (err !== STOP && !(err instanceof RangeError)) throw err;
  }
  const out = applyEdits();
  src = "";
  return out;
}

/** `interface A {}` + `export { A }` exports nothing. */
function dropTypeExports(): void {
  if (exportNames.length === 0 || typeNames.length === 0) return;
  const types = new Set(typeNames);
  for (let i = 0; i < exportNames.length; i++) {
    if (!types.has(exportNames[i]) || topNames.has(exportNames[i])) continue;
    const at = exportEdits[i];
    editTo[at] = exportEnds[i];
    editText[at] = null;
  }
}

/* ------------------------------------------------------------------ */
/*  Edits                                                              */
/* ------------------------------------------------------------------ */

function edit(from: number, to: number, text: string | null): void {
  editFrom[edits] = from;
  editTo[edits] = to;
  editText[edits++] = text;
}

function erase(from: number, to: number): void {
  edit(from, to, null);
}

/** Takes out a statement, in place of the edits made in it. */
function eraseStatement(from: number, mark: number): void {
  edits = mark;
  // `a` + `type B = C` + `(d)` is no call of a
  const joins =
    token === T.ParenL || token === T.BracketL || token === T.Template ||
    token === T.Sign || token === T.Slash || token === T.Less;
  edit(from, lastEnd, joins ? ";" + blank(from + 1, lastEnd) : null);
}

const SPACES = " ".repeat(64);

/** The line breaks of the range, then as many spaces as follow the last one. */
function blank(from: number, to: number): string {
  let breaks = 0;
  let lineStart = from;
  for (let i = from; i < to; i++) {
    if (src.charCodeAt(i) === 10) {
      breaks++;
      lineStart = i + 1;
    }
  }
  const width = to - lineStart;
  const spaces = width <= 64 ? SPACES.slice(0, width) : " ".repeat(width);
  return breaks === 0 ? spaces : "\n".repeat(breaks) + spaces;
}

function hasLineBreak(from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (src.charCodeAt(i) === 10) return true;
  return false;
}

function applyEdits(): string {
  if (edits === 0) return src;
  let out = "";
  let at = 0;
  for (let i = 0; i < edits; i++) {
    const from = editFrom[i];
    const to = editTo[i];
    out += src.slice(at, from) + (editText[i] ?? blank(from, to));
    at = to;
  }
  return out + src.slice(at);
}

/* ------------------------------------------------------------------ */
/*  Tokens                                                             */
/* ------------------------------------------------------------------ */

function lineEnd(i: number): number {
  const at = src.indexOf("\n", i);
  return at === -1 ? size : at;
}

/** The index of what follows white space and comments; sets spaceBreaks. */
function skipSpace(i: number): number {
  spaceBreaks = false;
  for (;;) {
    const c = src.charCodeAt(i);
    if (c === 32) i++;
    else if (c === 10) {
      spaceBreaks = true;
      i++;
    } else if (c === 47) {
      const after = src.charCodeAt(i + 1);
      if (after === 47) i = lineEnd(i + 2);
      else if (after === 42) {
        const close = src.indexOf("*/", i + 2);
        if (close === -1) throw STOP;
        if (!spaceBreaks) spaceBreaks = hasLineBreak(i, close);
        i = close + 2;
      } else return i;
    } else if (c < 128 ? CHARS[c] === 2 : isWideSpace(c)) i++;
    else return i;
  }
}

function wordEnd(i: number): number {
  for (let c; (c = src.charCodeAt(i)), c < 128 ? CHARS[c] === 1 : isWordPart(c); ) {
    i++;
    // \u{61}
    if (c === 92 && src.charCodeAt(i + 1) === 123) i = src.indexOf("}", i) + 1 || size;
  }
  return i;
}

function wordAt(from: number, to: number): number {
  const length = to - from;
  const c = src.charCodeAt(from);
  if (c < 97 || c > 122 || length > 10) return W.None;
  const slot = WORD_SLOTS[(c - 97) * 16 + length];
  if (slot !== undefined) {
    for (let i = 0; i < slot.length; i++) if (src.startsWith(slot[i][0], from)) return slot[i][1];
  }
  return W.None;
}

/** Moves on from `to`, when what comes before it has been dealt with. */
function jump(to: number): void {
  end = to;
  next();
}

function next(): void {
  lastEnd = end;
  const i = skipSpace(end);
  newline = spaceBreaks;
  start = i;
  word = W.None;
  const c = src.charCodeAt(i);
  if (c >= 128 || CHARS[c] === 1) {
    if (c >= 48 && c <= 57) {
      token = T.Number;
      end = numberEnd(i);
    } else {
      token = T.Name;
      end = wordEnd(i);
      word = wordAt(i, end);
    }
    return;
  }
  const d = src.charCodeAt(i + 1);
  let length = 1;
  switch (c) {
    case 34: // "
    case 39: // '
      token = T.String;
      end = stringEnd(i, c);
      return;
    case 96: token = T.Template; break;
    case 40: token = T.ParenL; break;
    case 41: token = T.ParenR; break;
    case 91: token = T.BracketL; break;
    case 93: token = T.BracketR; break;
    case 123: token = T.BraceL; break;
    case 125: token = T.BraceR; break;
    case 44: token = T.Comma; break;
    case 59: token = T.Semi; break;
    case 58: token = T.Colon; break;
    case 64: token = T.At; break;
    case 126: token = T.Tilde; break;
    case 35: // #
      token = T.Private;
      end = wordEnd(i + 1);
      return;
    case 46: // .
      if (d >= 48 && d <= 57) {
        token = T.Number;
        end = numberEnd(i);
        return;
      }
      if (d === 46 && src.charCodeAt(i + 2) === 46) {
        token = T.Ellipsis;
        length = 3;
      } else token = T.Dot;
      break;
    case 61: // =
      if (d === 62) {
        token = T.Arrow;
        length = 2;
      } else if (d === 61) {
        token = T.Operator;
        length = src.charCodeAt(i + 2) === 61 ? 3 : 2;
      } else token = T.Equals;
      break;
    case 33: // !
      if (d === 61) {
        token = T.Operator;
        length = src.charCodeAt(i + 2) === 61 ? 3 : 2;
      } else token = T.Bang;
      break;
    case 63: // ?
      if (d === 46) {
        const e = src.charCodeAt(i + 2);
        if (e >= 48 && e <= 57) token = T.Question;
        else {
          token = T.QuestionDot;
          length = 2;
        }
      } else if (d === 63) {
        token = T.Operator;
        length = src.charCodeAt(i + 2) === 61 ? 3 : 2;
      } else token = T.Question;
      break;
    case 43: // +
    case 45: // -
      if (d === c) {
        token = T.Update;
        length = 2;
      } else if (d === 61) {
        token = T.Operator;
        length = 2;
      } else token = T.Sign;
      break;
    case 47: // /
      token = T.Slash;
      if (d === 61) length = 2;
      break;
    case 60: // <
      if (d === 61) {
        token = T.Operator;
        length = 2;
      } else token = T.Less; // << too: `f<<T>() => void>()`
      break;
    case 42: // *
      if (d === 42) {
        token = T.Operator;
        length = src.charCodeAt(i + 2) === 61 ? 3 : 2;
      } else if (d === 61) {
        token = T.Operator;
        length = 2;
      } else token = T.Star;
      break;
    case 62: // >, >>, >>>, and each with =
      token = T.Operator;
      while (src.charCodeAt(i + length) === 62) length++;
      if (src.charCodeAt(i + length) === 61) length++;
      break;
    case 37: // %
    case 38: // &
    case 94: // ^
    case 124: // |
      token = T.Operator;
      if (d === c) length++;
      if (src.charCodeAt(i + length) === 61) length++;
      break;
    default:
      token = i >= size ? T.End : T.Unknown;
      if (token === T.End) length = 0;
  }
  end = i + length;
}

function numberEnd(i: number): number {
  const d = src.charCodeAt(i + 1) | 32;
  if (src.charCodeAt(i) === 48 && (d === 120 || d === 98 || d === 111)) return wordEnd(i + 2);
  let dot = false;
  for (;;) {
    const c = src.charCodeAt(i);
    if (c === 46 && !dot) dot = true;
    else if ((c === 43 || c === 45) && (src.charCodeAt(i - 1) | 32) === 101) dot = true;
    else if (!isWordPart(c)) return i;
    i++;
  }
}

function stringEnd(i: number, quote: number): number {
  for (i++; i < size; i++) {
    const c = src.charCodeAt(i);
    if (c === quote) return i + 1;
    if (c === 92) i++;
    else if (c === 10) break;
  }
  throw STOP;
}

/** The index after the template starting at i, for those in types. */
function templateEnd(i: number): number {
  for (i++; i < size; i++) {
    const c = src.charCodeAt(i);
    if (c === 96) return i + 1;
    if (c === 92) i++;
    else if (c === 36 && src.charCodeAt(i + 1) === 123) i = balancedEnd(i + 1) - 1;
  }
  throw STOP;
}

// For a token that was compared before: TypeScript doesn't see next() change it.
const tokenIs = (what: T): boolean => token === what;
const wordIs = (what: W): boolean => word === what;
const currentToken = (): T => token;
const currentWord = (): W => word;

function expect(what: T): void {
  if (token !== what) throw STOP;
  next();
}

/** The character after the current token, white space and comments skipped. */
function peek(): number {
  return src.charCodeAt(skipSpace(end));
}

/** Whether a name follows on the same line. */
function wordFollows(): boolean {
  const at = skipSpace(end);
  if (spaceBreaks || !isWordStart(src.charCodeAt(at))) return false;
  const w = wordAt(at, wordEnd(at));
  return w !== W.In && w !== W.Instanceof;
}

function endStatement(): void {
  if (token === T.Semi) next();
}

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

// These work on positions in the source rather than on tokens, and return
// where a type ends. -1: there is no type.

/** The index after the bracket that closes the one at i. Only for types: no regular expressions. */
function balancedEnd(i: number): number {
  let depth = 0;
  for (; i < size; i++) {
    const c = src.charCodeAt(i);
    if (c >= 97 && c <= 122) continue;
    switch (c) {
      case 40: case 91: case 123:
        depth++;
        break;
      case 41: case 93: case 125:
        if (--depth === 0) return i + 1;
        break;
      case 34: case 39:
        i = stringEnd(i, c) - 1;
        break;
      case 96:
        i = templateEnd(i) - 1;
        break;
      case 47:
        i = skipComment(i);
    }
  }
  throw STOP;
}

/** The last index of the comment at i, or i when there is none. */
function skipComment(i: number): number {
  const c = src.charCodeAt(i + 1);
  if (c !== 47 && c !== 42) return i;
  const after = skipSpace(i);
  return after - 1;
}

/** The index after the `>` that closes the `<` at i. */
function anglesEnd(i: number): number {
  if (i >= openFrom && i < openTo) throw STOP;
  let depth = 0;
  let clear = i; // no `>` from here on
  scan: for (; i < size; i++) {
    const c = src.charCodeAt(i);
    if (c >= 97 && c <= 122) continue;
    switch (c) {
      case 60:
        depth++;
        break;
      case 62:
        // not the one of =>
        if (src.charCodeAt(i - 1) !== 61 && --depth === 0) return i + 1;
        clear = i + 1;
        break;
      case 40: case 91: case 123:
        clear = balancedEnd(i);
        i = clear - 1;
        break;
      case 41: case 93: case 125: case 59:
        break scan;
      case 34: case 39:
        i = stringEnd(i, c) - 1;
        break;
      case 96:
        i = templateEnd(i) - 1;
        break;
      case 47:
        i = skipComment(i);
    }
  }
  openFrom = clear;
  openTo = i;
  throw STOP;
}

const isWord = (text: string, from: number, to: number): boolean =>
  to - from === text.length && src.startsWith(text, from);

/** Whether `extends` is at i. */
const isExtends = (i: number): boolean =>
  src.charCodeAt(i) === 101 && src.startsWith("extends", i) && !isWordPart(src.charCodeAt(i + 7));

/** `(` starts the parameters of a function type, not a type in parentheses. */
function startsFunctionType(i: number): boolean {
  i = skipSpace(i + 1);
  let c = src.charCodeAt(i);
  if (c === 41 || c === 46) return true;
  if (c === 123 || c === 91) i = balancedEnd(i);
  else if (isWordStart(c)) i = wordEnd(i);
  else return false;
  i = skipSpace(i);
  c = src.charCodeAt(i);
  if (c === 58 || c === 44 || c === 63 || c === 61) return true;
  return c === 41 && src.startsWith("=>", skipSpace(i + 1));
}

/** Where the type from i on ends. `bound`: after `extends`, where a `?` is the outer type's. */
function typeEnd(i: number, bound = false): number {
  i = skipSpace(i);
  let c = src.charCodeAt(i);
  if (c === 124 || c === 38) i = skipSpace(i + 1);
  for (;;) {
    // one member of a union or intersection, with what comes before it
    let to = -1;
    for (;;) {
      c = src.charCodeAt(i);
      if (!isWordStart(c)) break;
      to = wordEnd(i);
      const length = to - i;
      if (c === 110 && length === 3 && isWord("new", i, to)) {
        // new (...) => T, new <T>(...) => T
        const after = skipSpace(to);
        if (src.charCodeAt(after) === 40 || src.charCodeAt(after) === 60) return functionTypeEnd(after);
        break;
      }
      if (c === 105 && length === 5 && isWord("infer", i, to)) {
        const name = skipSpace(to);
        if (!isWordStart(src.charCodeAt(name))) break;
        to = wordEnd(name);
        // `infer U extends X`, unless it is a condition on U
        const at = skipSpace(to);
        if (isExtends(at)) {
          const limit = typeEnd(at + 7, true);
          if (limit !== -1 && (bound || src.charCodeAt(skipSpace(limit)) !== 63)) to = limit;
        }
        break;
      }
      const operator =
        (length === 5 && (isWord("keyof", i, to))) ||
        (length === 6 && (isWord("unique", i, to) || isWord("typeof", i, to))) ||
        (length === 7 && isWord("asserts", i, to)) ||
        (length === 8 && (isWord("readonly", i, to) || isWord("abstract", i, to)));
      if (!operator) break;
      const after = skipSpace(to);
      const d = src.charCodeAt(after);
      // the operators may be names of types too
      if (!isWordStart(d) && d !== 40 && d !== 123 && d !== 91 && d !== 34 && d !== 39 && d !== 96) break;
      if (d === 91 && c !== 107 && c !== 114) break;
      if (isWord("is", after, wordEnd(after)) || (spaceBreaks && c === 97)) break;
      i = after;
      to = -1;
    }
    if (to !== -1) {
      // import("x"), then Name.Name, Name<T>
      if (src.charCodeAt(to) === 40 && isWord("import", i, to)) to = balancedEnd(to);
      for (;;) {
        const at = skipSpace(to);
        const d = src.charCodeAt(at);
        if (d === 46 && src.charCodeAt(at + 1) !== 46) {
          const name = skipSpace(at + 1);
          const nameEnd = wordEnd(src.charCodeAt(name) === 35 ? name + 1 : name);
          if (nameEnd === name) return -1;
          to = nameEnd;
        } else {
          if (d === 60 && !spaceBreaks) to = anglesEnd(at);
          break;
        }
      }
      const at = skipSpace(to);
      if (src.charCodeAt(at) === 105 && !spaceBreaks && isWord("is", at, wordEnd(at))) return typeEnd(at + 2);
    } else if (c === 40) {
      if (startsFunctionType(i)) return functionTypeEnd(i);
      to = balancedEnd(i);
    } else if (c === 123 || c === 91) {
      to = balancedEnd(i);
    } else if (c === 60) {
      return functionTypeEnd(i);
    } else if (c === 34 || c === 39) {
      to = stringEnd(i, c);
    } else if (c === 96) {
      to = templateEnd(i);
    } else if ((c >= 48 && c <= 57) || c === 46) {
      to = numberEnd(i);
    } else if (c === 45) {
      const digits = skipSpace(i + 1);
      to = numberEnd(digits);
      if (to === digits) return -1;
    } else {
      return -1;
    }

    // T[], T[K]
    let at = skipSpace(to);
    while (src.charCodeAt(at) === 91 && !spaceBreaks) {
      to = balancedEnd(at);
      at = skipSpace(to);
    }
    c = src.charCodeAt(at);
    const d = src.charCodeAt(at + 1);
    if ((c === 124 || c === 38) && d !== c && d !== 61) {
      i = skipSpace(at + 1);
      continue;
    }
    // T extends U ? X : Y
    if (!bound && !spaceBreaks && isExtends(at)) {
      const limit = typeEnd(at + 7, true);
      if (limit === -1) return -1;
      const question = skipSpace(limit);
      if (src.charCodeAt(question) !== 63) return -1;
      const yes = typeEnd(question + 1);
      if (yes === -1) return -1;
      const colon = skipSpace(yes);
      return src.charCodeAt(colon) === 58 ? typeEnd(colon + 1) : -1;
    }
    return to;
  }
}

/** Where the function type ends whose type parameters or parameters are at i. */
function functionTypeEnd(i: number): number {
  if (src.charCodeAt(i) === 60) i = skipSpace(anglesEnd(i));
  if (src.charCodeAt(i) !== 40) return -1;
  const arrow = skipSpace(balancedEnd(i));
  return src.startsWith("=>", arrow) ? typeEnd(arrow + 2) : -1;
}

/** Where the type arguments at i end, or -1 when `<` is an operator there. */
function typeArgumentsEnd(i: number): number {
  do {
    i = typeEnd(i + 1);
    if (i === -1) return -1;
    i = skipSpace(i);
  } while (src.charCodeAt(i) === 44);
  return src.charCodeAt(i) === 62 ? i + 1 : -1;
}

/**
 * Like typeArgumentsEnd(), after an expression: `a < b > c` compares. What
 * follows decides, by TypeScript's rule.
 */
function callTypeArgumentsEnd(i: number): number {
  let to = -1;
  try {
    to = typeArgumentsEnd(i);
  } catch (err) {
    if (err !== STOP) throw err;
  }
  if (to === -1) return -1;
  const at = skipSpace(to);
  const c = src.charCodeAt(at);
  if (c === 40 || c === 96) return to;
  if (c === 60 || c === 62 || c === 43 || c === 45) return -1;
  if (spaceBreaks) return to;
  if (isWordStart(c)) {
    const w = wordAt(at, wordEnd(at));
    return w === W.In || w === W.Instanceof || w === W.As || w === W.Satisfies ? to : -1;
  }
  // the start of an expression
  if (c === 33) return src.charCodeAt(at + 1) === 61 ? to : -1;
  const starts = (c >= 48 && c <= 57) || c === 34 || c === 39 || c === 91 || c === 123 || c === 126 || c === 35 || c === 64;
  return starts ? -1 : to;
}

/** Takes out the `: Type` the token starts. */
function typeAnnotation(): void {
  const to = typeEnd(end);
  if (to === -1) throw STOP;
  erase(start, to);
  jump(to);
}

/** Takes out the `<T>` of a declaration, if it has one. */
function typeParameters(): void {
  if (token !== T.Less) return;
  const to = anglesEnd(start);
  erase(start, to);
  jump(to);
}

/* ------------------------------------------------------------------ */
/*  Expressions                                                        */
/* ------------------------------------------------------------------ */

function expression(): void {
  assignment();
  while (token === T.Comma) {
    next();
    assignment();
  }
}

/** An expression in brackets of its own, where a `:` means what it says. */
function enclosed(): void {
  const taken = colonIsTaken;
  colonIsTaken = false;
  expression();
  colonIsTaken = taken;
}

function startsExpression(): boolean {
  switch (token) {
    case T.Name:
      return word !== W.In && word !== W.Instanceof && word !== W.As && word !== W.Satisfies;
    case T.Number: case T.String: case T.Private: case T.Template: case T.ParenL: case T.BracketL:
    case T.BraceL: case T.Less: case T.Bang: case T.At: case T.Slash: case T.Sign: case T.Update:
    case T.Tilde:
      return true;
  }
  return false;
}

/**
 * Everything up to a comma: operands with operators between them. Which one
 * binds tighter makes no difference to where the types are.
 */
function assignment(): void {
  for (;;) {
    // where to close the parenthesis opened in place of a type assertion
    let wrapped = false;
    for (let prefix = true; prefix; ) {
      switch (token) {
        case T.Bang: case T.Tilde: case T.Sign: case T.Update: case T.Ellipsis:
          next();
          continue;
        case T.Less: {
          if (jsx && !isGenericArrow()) break;
          // <T>value, or <T>(a: T) => ...
          const from = start;
          const to = anglesEnd(from);
          const mark = edits;
          erase(from, to);
          jump(to);
          // Parentheses keep the value where it is: `return` ends at a line
          // break, and `=> {` starts a function body.
          const breaks = newline || hasLineBreak(from, to);
          const wraps = breaks || tokenIs(T.BraceL) || word === W.Function || word === W.Class;
          if (tokenIs(T.ParenL)) {
            const paren = edits;
            edit(start, start, "");
            const open = start;
            if (parenthesized()) {
              if (breaks) {
                editText[mark] = "(" + blank(from + 1, to);
                editTo[paren] = open + 1;
                editText[paren] = null;
              }
              return;
            }
            if (breaks) {
              editText[mark] = "(" + blank(from + 1, to);
              wrapped = true;
            }
            postfix();
            prefix = false;
            continue;
          }
          if (wraps && !wrapped) {
            editText[mark] = "(" + blank(from + 1, to);
            wrapped = true;
          }
          continue;
        }
        case T.Name:
          switch (word) {
            case W.Typeof: case W.Void: case W.Delete: case W.New: case W.Await: case W.Yield: {
              const isYield = word === W.Yield;
              next();
              if (isYield && tokenIs(T.Star)) next();
              if (startsExpression() && !(isYield && newline)) continue;
              // `yield` on its own, new.target, or a variable with that name
              if (arrowFollows()) return;
              postfix();
              prefix = false;
              continue;
            }
          }
      }
      if (!prefix) break;
      if (primary()) return;
      postfix();
      prefix = false;
    }
    if (wrapped) edit(lastEnd, lastEnd, ")");

    // value as T, value satisfies T
    while (token === T.Name && (word === W.As || word === W.Satisfies) && !newline) {
      const to = typeEnd(end);
      if (to === -1) return;
      erase(start, to);
      jump(to);
      if (newline && (tokenIs(T.ParenL) || tokenIs(T.BracketL) || tokenIs(T.Template))) {
        // the type ended the statement; the value would go on
        edit(to, to, ";");
        return;
      }
    }

    switch (token) {
      case T.Equals: case T.Operator: case T.Star: case T.Slash: case T.Sign: case T.Less:
        next();
        // <<, <<=
        if (token === T.Less && start === lastEnd) next();
        if (token === T.Operator && start === lastEnd) next();
        continue;
      case T.Name:
        if (word === W.In || word === W.Instanceof) {
          next();
          continue;
        }
        return;
      case T.Question: {
        const c = peek();
        if (c === 44 || c === 41 || c === 58 || c === 61) {
          // an optional parameter: (a?, b?: T) =>
          erase(start, end);
          next();
          return;
        }
        next();
        const taken = colonIsTaken;
        colonIsTaken = true;
        assignment();
        colonIsTaken = taken;
        expect(T.Colon);
        continue;
      }
    }
    return;
  }
}

/** `<` starts an arrow function's type parameters in a file with JSX. */
function isGenericArrow(): boolean {
  let i = skipSpace(end);
  if (!isWordStart(src.charCodeAt(i))) return false;
  let to = wordEnd(i);
  if (isWord("const", i, to)) {
    i = skipSpace(to);
    if (isWordStart(src.charCodeAt(i))) to = wordEnd(i);
  }
  i = skipSpace(to);
  const c = src.charCodeAt(i);
  if (c === 44 || c === 61) return true;
  if (!isExtends(i)) return false;
  const after = src.charCodeAt(skipSpace(i + 7));
  return after !== 61 && after !== 62 && after !== 47;
}

/** The body of an arrow function, if the token is its arrow. */
function arrowFollows(): boolean {
  if (token !== T.Arrow) return false;
  next();
  if (tokenIs(T.BraceL)) block();
  else assignment();
  return true;
}

/** An operand without what may follow it. True for an arrow function, which nothing can follow. */
function primary(): boolean {
  switch (token) {
    case T.Name:
      switch (word) {
        case W.Function:
          functionRest();
          return false;
        case W.Class:
          classRest();
          return false;
        case W.Async:
          return asyncRest();
        case W.Case: case W.Default: case W.Else: case W.Extends: case W.In: case W.Instanceof:
          throw STOP;
      }
      next();
      return arrowFollows();
    case T.Number: case T.String: case T.Private:
      next();
      return false;
    case T.Template:
      template();
      return false;
    case T.ParenL:
      return parenthesized();
    case T.BracketL: {
      const taken = colonIsTaken;
      colonIsTaken = false;
      next();
      while (!tokenIs(T.BracketR)) {
        if (tokenIs(T.Comma)) next();
        else assignment();
      }
      colonIsTaken = taken;
      next();
      return false;
    }
    case T.BraceL:
      objectLiteral();
      return false;
    case T.Slash:
      regex();
      return false;
    case T.Less:
      jump(jsxElementEnd(start));
      return false;
    case T.At:
      decorators();
      classRest();
      return false;
  }
  throw STOP;
}

/** Calls, members, non-null marks and type arguments after an operand. */
function postfix(): void {
  for (;;) {
    switch (token) {
      case T.Dot:
        next();
        if (!tokenIs(T.Name) && !tokenIs(T.Private)) throw STOP;
        next();
        continue;
      case T.QuestionDot:
        next();
        if (tokenIs(T.Name) || tokenIs(T.Private)) next();
        continue;
      case T.BracketL:
        next();
        enclosed();
        expect(T.BracketR);
        continue;
      case T.ParenL: {
        const taken = colonIsTaken;
        colonIsTaken = false;
        next();
        while (!tokenIs(T.ParenR)) {
          if (tokenIs(T.Comma)) next();
          else assignment();
        }
        colonIsTaken = taken;
        next();
        continue;
      }
      case T.Template:
        template();
        continue;
      case T.Bang:
        if (newline) return;
        erase(start, end);
        next();
        continue;
      case T.Update:
        if (newline) return;
        next();
        return;
      case T.Less: {
        const to = callTypeArgumentsEnd(start);
        if (to === -1) return;
        erase(start, to);
        jump(to);
        continue;
      }
    }
    return;
  }
}

/** From the backtick on. */
function template(): void {
  let i = end;
  for (; i < size; i++) {
    const c = src.charCodeAt(i);
    if (c === 96) {
      jump(i + 1);
      return;
    }
    if (c === 92) i++;
    else if (c === 36 && src.charCodeAt(i + 1) === 123) {
      jump(i + 2);
      enclosed();
      if (token !== T.BraceR) throw STOP;
      i = start;
    }
  }
  throw STOP;
}

function regex(): void {
  let inClass = false;
  for (let i = start + 1; i < size; i++) {
    const c = src.charCodeAt(i);
    if (c === 92) i++;
    else if (c === 10) break;
    else if (c === 91) inClass = true;
    else if (c === 93) inClass = false;
    else if (c === 47 && !inClass) {
      jump(wordEnd(i + 1));
      return;
    }
  }
  throw STOP;
}

/**
 * From `(` on: parameters or an expression, which look alike up to the `)`.
 * True when it was an arrow function, whose body has then been read too.
 */
function parenthesized(): boolean {
  const taken = colonIsTaken;
  colonIsTaken = false;
  next();
  // only parameters can be empty or have a type
  let isArrow = token === T.ParenR;
  while (token !== T.ParenR) {
    if (token === T.Comma) {
      next();
      continue;
    }
    assignment();
    if (token === T.Colon) {
      isArrow = true;
      typeAnnotation();
      if (tokenIs(T.Equals)) {
        next();
        assignment();
      }
    }
  }
  colonIsTaken = taken;
  const close = start;
  next();
  if (tokenIs(T.Arrow)) return arrowFollows();
  if (!tokenIs(T.Colon)) return false;
  if (!taken || isArrow) {
    returnType(close);
    return arrowFollows();
  }

  // a ? (b) : c => d. An arrow function if the `:` of the condition follows it.
  if (notArrows.has(close)) return false;
  const before = { start, end, lastEnd, newline, edits, declared, blockNames };
  try {
    const to = typeEnd(end);
    if (to !== -1 && src.startsWith("=>", skipSpace(to))) {
      returnType(close);
      if (arrowFollows() && tokenIs(T.Colon)) return true;
    }
  } catch (err) {
    if (err !== STOP) throw err;
  }
  notArrows.add(close);
  ({ start, end, lastEnd, newline, edits, declared, blockNames } = before);
  token = T.Colon;
  word = W.None;
  colonIsTaken = taken;
  return false;
}

/** The return type of an arrow function whose parameters close at `close`. */
function returnType(close: number): void {
  const from = start;
  const to = typeEnd(end);
  if (to === -1) throw STOP;
  if (hasLineBreak(close, to)) {
    // the arrow has to be on the line of the parenthesis
    edit(close, to, " " + blank(close + 1, to) + ")");
  } else {
    erase(from, to);
  }
  jump(to);
}

function asyncRest(): boolean {
  next();
  if (token === T.Name && !newline) {
    if (word === W.Function) {
      functionRest();
      return false;
    }
    if (word !== W.In && word !== W.Instanceof && word !== W.As && word !== W.Satisfies) {
      next();
      return arrowFollows();
    }
  }
  if (token === T.Less) {
    // async <T>(a: T) => ..., or a comparison
    const from = start;
    let to = -1;
    try {
      to = anglesEnd(from);
    } catch (err) {
      if (err !== STOP) throw err;
    }
    if (to === -1 || src.charCodeAt(skipSpace(to)) !== 40) return false;
    const breaks = hasLineBreak(from, skipSpace(to));
    const mark = edits;
    erase(from, to);
    jump(to);
    const open = start;
    edit(open, open, "");
    if (!parenthesized()) return false;
    if (breaks) {
      editText[mark] = "(" + blank(from + 1, to);
      editTo[mark + 1] = open + 1;
      editText[mark + 1] = null;
    }
    return true;
  }
  if (token === T.ParenL && !newline) return parenthesized();
  return arrowFollows();
}

function objectLiteral(): void {
  const taken = colonIsTaken;
  colonIsTaken = false;
  next();
  while (token !== T.BraceR) {
    if (token === T.Comma) {
      next();
      continue;
    }
    if (token === T.Ellipsis) {
      assignment();
      continue;
    }
    while (token === T.Name && (word === W.Async || word === W.Get || word === W.Set)) {
      const c = peek();
      // the name of the property itself
      if (c === 44 || c === 58 || c === 40 || c === 125 || c === 61 || c === 60) break;
      next();
    }
    if (token === T.Star) next();
    propertyName();
    if (token === T.ParenL || token === T.Less) {
      functionSignature();
      block();
    } else if (token === T.Colon || token === T.Equals) {
      // `{ a = 1 }` is a pattern
      next();
      assignment();
    }
  }
  colonIsTaken = taken;
  next();
}

function propertyName(): void {
  if (token === T.BracketL) {
    next();
    enclosed();
    expect(T.BracketR);
  } else if (token === T.Name || token === T.String || token === T.Number || token === T.Private) {
    next();
  } else {
    throw STOP;
  }
}

/* ------------------------------------------------------------------ */
/*  JSX                                                                */
/* ------------------------------------------------------------------ */

function jsxNameEnd(i: number): number {
  for (let c; (c = src.charCodeAt(i)), isWordPart(c) || c === 45 || c === 46 || c === 58; ) i++;
  return i;
}

/** The index after the `}` of an expression in JSX, from its `{` on. */
function jsxExpressionEnd(i: number): number {
  jump(i + 1);
  if (token !== T.BraceR) enclosed();
  if (token !== T.BraceR) throw STOP;
  return end;
}

/** The index after the element that starts at i. */
function jsxElementEnd(i: number): number {
  i = skipSpace(i + 1);
  i = skipSpace(jsxNameEnd(i));
  if (src.charCodeAt(i) === 60) {
    const to = anglesEnd(i);
    erase(i, to);
    i = to;
  }
  // attributes
  for (;;) {
    i = skipSpace(i);
    const c = src.charCodeAt(i);
    if (c === 62) {
      i++;
      break;
    }
    if (c === 47) return skipSpace(i + 1) + 1;
    if (c === 123) i = jsxExpressionEnd(i);
    else if (c === 61) {
      i = skipSpace(i + 1);
      const quote = src.charCodeAt(i);
      if (quote === 34 || quote === 39) {
        i = src.indexOf(src[i], i + 1) + 1;
        if (i === 0) throw STOP;
      } else if (quote === 60) i = jsxElementEnd(i);
      else if (quote !== 123) throw STOP;
    } else {
      const to = jsxNameEnd(i);
      if (to === i) throw STOP;
      i = to;
    }
  }
  // children, up to the closing tag
  for (; i < size; ) {
    const c = src.charCodeAt(i);
    if (c === 123) i = jsxExpressionEnd(i);
    else if (c === 60) {
      const name = skipSpace(i + 1);
      if (src.charCodeAt(name) === 47) {
        const close = skipSpace(jsxNameEnd(skipSpace(name + 1)));
        if (src.charCodeAt(close) !== 62) throw STOP;
        return close + 1;
      }
      i = jsxElementEnd(i);
    } else i++;
  }
  throw STOP;
}

/* ------------------------------------------------------------------ */
/*  Functions and classes                                              */
/* ------------------------------------------------------------------ */

function declare(name: string): void {
  (blockNames ??= new Set()).add(name);
  declared?.push(name);
}

/** From `function` on. False when it has no body: an overload. */
function functionRest(isDeclaration = false): boolean {
  next();
  if (token === T.Star) next();
  if (token === T.Name) {
    if (isDeclaration) declare(src.slice(start, end));
    next();
  }
  functionSignature();
  if (token !== T.BraceL) return false;
  block();
  return true;
}

/** The type parameters, parameters and return type; the names of parameter properties. */
function functionSignature(): string[] | null {
  typeParameters();
  const properties = parameters();
  if (token === T.Colon) typeAnnotation();
  return properties;
}

const isParameterModifier = (w: number): boolean =>
  w === W.Public || w === W.Private || w === W.Protected || w === W.Readonly || w === W.Override;

function parameters(): string[] | null {
  let properties: string[] | null = null;
  const taken = colonIsTaken;
  colonIsTaken = false;
  expect(T.ParenL);
  while (token !== T.ParenR) {
    if (token === T.Comma) {
      next();
      continue;
    }
    if (token === T.At) decorators();
    const from = start;
    const isThis = token === T.Name && word === W.This;
    let isProperty = false;
    while (token === T.Name && isParameterModifier(word)) {
      const c = peek();
      if (!isWordStart(c) && c !== 123 && c !== 91) break;
      erase(start, end);
      isProperty = true;
      next();
    }
    if (token === T.Ellipsis) next();
    if (token === T.Name) {
      if (isProperty) (properties ??= []).push(src.slice(start, end));
      next();
    } else if (token === T.BraceL || token === T.BracketL) primary();
    else throw STOP;
    if (tokenIs(T.Question)) {
      erase(start, end);
      next();
    }
    const mark = edits;
    if (tokenIs(T.Colon)) typeAnnotation();
    if (isThis) {
      // `this: T` is no parameter
      edits = mark;
      if (tokenIs(T.Comma)) next();
      erase(from, lastEnd);
      continue;
    }
    if (tokenIs(T.Equals)) {
      next();
      assignment();
    }
  }
  colonIsTaken = taken;
  next();
  return properties;
}

function block(): void {
  const taken = colonIsTaken;
  const names = declared;
  const outerNames = blockNames;
  colonIsTaken = false;
  declared = blockNames = null;
  expect(T.BraceL);
  while (token !== T.BraceR) statement();
  next();
  colonIsTaken = taken;
  declared = names;
  blockNames = outerNames;
}

/** The body of a constructor that has parameter properties. */
function constructorBody(properties: string[], isDerived: boolean): void {
  const assign = properties.map((name) => ` this.${name} = ${name};`).join("");
  expect(T.BraceL);
  if (!isDerived) edit(lastEnd, lastEnd, assign);
  while (token !== T.BraceR) {
    // after super(), which makes `this`
    const isSuper = isDerived && token === T.Name && isWord("super", start, end) && peek() === 40;
    statement();
    if (isSuper) {
      edit(lastEnd, lastEnd, ";" + assign);
      isDerived = false;
    }
  }
  next();
}

function decorators(): void {
  while (token === T.At) {
    next();
    if (tokenIs(T.ParenL)) {
      parenthesized();
      continue;
    }
    // name.name<T>(...)
    for (;;) {
      if (!tokenIs(T.Name) && !tokenIs(T.Private)) throw STOP;
      next();
      if (tokenIs(T.Bang)) {
        erase(start, end);
        next();
      }
      if (!tokenIs(T.Dot)) break;
      next();
    }
    if (tokenIs(T.Less)) {
      const to = anglesEnd(start);
      erase(start, to);
      jump(to);
    }
    if (tokenIs(T.ParenL)) parenthesized();
  }
}

/** From `class` on. */
function classRest(isDeclaration = false): void {
  next();
  if (token === T.Name && word !== W.Extends && !(word === W.Implements && wordFollows())) {
    if (isDeclaration) declare(src.slice(start, end));
    next();
  }
  const names = declared;
  declared = null;
  typeParameters();
  const isDerived = token === T.Name && word === W.Extends;
  if (isDerived) {
    next();
    primary();
    for (;;) {
      postfix();
      if (token !== T.Less) break;
      // extends Base<T> {
      const to = anglesEnd(start);
      erase(start, to);
      jump(to);
    }
  }
  if (token === T.Name && word === W.Implements) {
    const from = start;
    let to = end;
    do {
      to = typeEnd(to);
      if (to === -1) throw STOP;
    } while (src.charCodeAt(skipSpace(to)) === 44 && (to = skipSpace(to) + 1));
    erase(from, to);
    jump(to);
  }
  const taken = colonIsTaken;
  colonIsTaken = false;
  expect(T.BraceL);
  while (token !== T.BraceR) {
    if (token === T.Semi) next();
    else member(isDerived);
  }
  colonIsTaken = taken;
  declared = names;
  next();
}

/** Whether the word before c is a modifier of a member, rather than its name. */
function isMemberStart(c: number): boolean {
  return isWordPart(c) || c === 91 || c === 42 || c === 35 || c === 34 || c === 39;
}

function member(isDerived: boolean): void {
  const from = start;
  const mark = edits;
  // declared, abstract, or an overload
  let typeOnly = false;
  let isStatic = false;
  if (token === T.At) decorators();
  for (; token === T.Name; ) {
    const w = word;
    const c = peek();
    const sameLine = !spaceBreaks;
    if (w === W.Static) {
      if (c === 123) {
        next();
        block();
        return;
      }
      if (!isMemberStart(c)) break;
      isStatic = true;
      next();
    } else if (w === W.Get || w === W.Set) {
      if (!isMemberStart(c) || c === 42) break;
      next();
    } else if (w === W.Async) {
      if (!isMemberStart(c) || !sameLine) break;
      next();
    } else if (isParameterModifier(w) || w === W.Abstract || w === W.Declare || w === W.Accessor) {
      if (!isMemberStart(c) || !sameLine) break;
      if (w === W.Abstract || w === W.Declare) typeOnly = true;
      erase(start, end);
      next();
    } else break;
    if (tokenIs(T.At)) decorators();
  }
  if (token === T.Star) next();

  if (token === T.BracketL) {
    // [key: string]: T
    const name = skipSpace(end);
    const to = wordEnd(name);
    if (to > name && src.charCodeAt(skipSpace(to)) === 58) {
      jump(balancedEnd(start));
      if (tokenIs(T.Colon)) typeAnnotation();
      endStatement();
      edits = mark;
      erase(from, lastEnd);
      return;
    }
  }
  const isConstructor =
    !isStatic && (isWord("constructor", start, end) || (token === T.String && isWord("constructor", start + 1, end - 1)));
  propertyName();
  if (token === T.Question || (token === T.Bang && !newline)) {
    erase(start, end);
    next();
  }

  if (token === T.ParenL || token === T.Less) {
    const properties = functionSignature();
    if (tokenIs(T.BraceL)) {
      if (isConstructor && properties) constructorBody(properties, isDerived);
      else block();
    } else typeOnly = true;
  } else {
    if (token === T.Colon) typeAnnotation();
    if (token === T.Equals) {
      next();
      assignment();
    }
    // `get: T` and a method on the next line would become a getter
    if (token !== T.Semi && token !== T.BraceR) edit(lastEnd, lastEnd, ";");
  }
  if (typeOnly) {
    if (token === T.Semi) next();
    edits = mark;
    erase(from, lastEnd);
  }
}

/* ------------------------------------------------------------------ */
/*  Statements                                                         */
/* ------------------------------------------------------------------ */

/** Reads a statement. False when it was only types, and is gone. */
function statement(): boolean {
  switch (token) {
    case T.BraceL:
      block();
      return true;
    case T.Semi:
      next();
      return false;
    case T.BraceR:
      throw STOP;
    case T.At: {
      const from = start;
      decorators();
      return declaration(from, edits);
    }
    case T.Name:
      if (word !== W.None) return declaration(start, edits);
  }
  return expressionStatement();
}

function expressionStatement(): boolean {
  expression();
  // a label
  if (token === T.Colon) {
    next();
    body();
    return true;
  }
  endStatement();
  return true;
}

/** The statement after a condition, a loop or a label: something has to be there. */
function body(): void {
  const mark = edits;
  if (!statement() && edits > mark) editText[mark] = ";" + blank(editFrom[mark] + 1, editTo[mark]);
}

function condition(): void {
  expect(T.ParenL);
  enclosed();
  expect(T.ParenR);
}

/**
 * A statement that starts with a word that may mean something. `from` is
 * where it starts, with `export` and decorators; `mark` the edits before it.
 */
function declaration(from: number, mark: number): boolean {
  switch (word) {
    case W.If:
      next();
      condition();
      body();
      while (token === T.Name && wordIs(W.Else)) {
        next();
        if (token !== T.Name || word !== W.If) {
          body();
          break;
        }
        next();
        condition();
        body();
      }
      return true;
    case W.For:
      forStatement();
      return true;
    case W.While: case W.With:
      next();
      condition();
      body();
      return true;
    case W.Do:
      next();
      body();
      next();
      condition();
      endStatement();
      return true;
    case W.Switch:
      switchStatement();
      return true;
    case W.Try:
      next();
      block();
      if (token === T.Name && wordIs(W.Catch)) {
        next();
        if (tokenIs(T.ParenL)) parameters();
        block();
      }
      if (token === T.Name && wordIs(W.Finally)) {
        next();
        block();
      }
      return true;
    case W.Return: case W.Throw:
      next();
      if (!newline && token !== T.Semi && token !== T.BraceR && token !== T.End) expression();
      endStatement();
      return true;
    case W.Break: case W.Continue:
      next();
      if (token === T.Name && !newline) next();
      endStatement();
      return true;
    case W.Const: {
      const at = skipSpace(end);
      if (isWord("enum", at, wordEnd(at))) {
        const keyword = start;
        next();
        enumDeclaration(from, keyword);
        return true;
      }
      variables();
      endStatement();
      return true;
    }
    case W.Let: case W.Var: {
      const c = peek();
      if (!isWordStart(c) && c !== 91 && c !== 123) break;
      variables();
      endStatement();
      return true;
    }
    case W.Using:
      if (!wordFollows()) break;
      variables();
      endStatement();
      return true;
    case W.Await: {
      // await using x = ...
      const at = skipSpace(end);
      const to = wordEnd(at);
      if (!isWord("using", at, to) || !isWordStart(src.charCodeAt(skipSpace(to))) || spaceBreaks) break;
      next();
      variables();
      endStatement();
      return true;
    }
    case W.Async: {
      const at = skipSpace(end);
      if (spaceBreaks || !isWord("function", at, wordEnd(at))) break;
      next();
      return functionDeclaration(from, mark);
    }
    case W.Function:
      return functionDeclaration(from, mark);
    case W.Abstract:
      if (!wordFollows()) break;
      erase(start, end);
      next();
      if (!wordIs(W.Class)) throw STOP;
      classRest(true);
      return true;
    case W.Class:
      classRest(true);
      return true;
    case W.Enum:
      if (!wordFollows()) break;
      enumDeclaration(from, start);
      return true;
    case W.Import:
      return importStatement(from, mark);
    case W.Export:
      return exportStatement(from, mark);
    case W.Type: {
      const at = skipSpace(end);
      if (spaceBreaks || !isWordStart(src.charCodeAt(at))) break;
      const c = src.charCodeAt(skipSpace(wordEnd(at)));
      if (c !== 61 && c !== 60) break;
      typeAlias();
      eraseStatement(from, mark);
      return false;
    }
    case W.Interface:
      if (!wordFollows()) break;
      interfaceRest();
      eraseStatement(from, mark);
      return false;
    case W.Declare:
      if (!wordFollows()) break;
      next();
      ambientDeclaration();
      eraseStatement(from, mark);
      return false;
    case W.Module: case W.Namespace:
      if (!wordFollows()) break;
      return namespaceDeclaration(from, mark);
  }
  return expressionStatement();
}

function functionDeclaration(from: number, mark: number): boolean {
  if (functionRest(true)) return true;
  endStatement();
  eraseStatement(from, mark);
  return false;
}

/** From `const`, `let`, `var` or `using` on, without the semicolon. */
function variables(): void {
  do {
    next();
    if (token === T.Name) {
      if (declared !== null) declared.push(src.slice(start, end));
      if (blockNames === topNames) topNames.add(src.slice(start, end));
      next();
    } else if (token === T.BraceL || token === T.BracketL) {
      const open = start;
      const names = declared;
      declared = null;
      primary();
      declared = names;
      // the names a pattern binds; not those in its default values
      if (names !== null || blockNames === topNames) {
        const bound = Array.from(src.slice(open, lastEnd).matchAll(/([\w$]+)\s*(?=[,}\]=])/g), (m) => m[1]);
        names?.push(...bound);
        if (blockNames === topNames) for (const name of bound) topNames.add(name);
      }
    } else throw STOP;
    if (tokenIs(T.Bang)) {
      erase(start, end);
      next();
    }
    if (tokenIs(T.Colon)) typeAnnotation();
    if (tokenIs(T.Equals)) {
      const names = declared;
      declared = null;
      next();
      assignment();
      declared = names;
    }
  } while (tokenIs(T.Comma));
}

function forStatement(): void {
  next();
  if (token === T.Name && word === W.Await) next();
  expect(T.ParenL);
  if (token === T.Name && (word === W.Const || word === W.Let || word === W.Var || (word === W.Using && wordFollows()))) {
    variables();
  } else if (token === T.Name && word === W.Await) {
    next();
    variables();
  } else if (token !== T.Semi) {
    enclosed();
  }
  if (token === T.Semi) {
    next();
    if (token !== T.Semi) enclosed();
    expect(T.Semi);
    if (!tokenIs(T.ParenR)) enclosed();
  } else if (token === T.Name) {
    // of, in
    next();
    enclosed();
  }
  expect(T.ParenR);
  body();
}

function switchStatement(): void {
  next();
  condition();
  expect(T.BraceL);
  while (token !== T.BraceR) {
    if (token === T.Name && word === W.Case) {
      next();
      const taken = colonIsTaken;
      colonIsTaken = true;
      expression();
      colonIsTaken = taken;
      expect(T.Colon);
    } else if (token === T.Name && word === W.Default) {
      next();
      expect(T.Colon);
    } else statement();
  }
  next();
}

/** From `type` on, up to and with its semicolon. */
function typeAlias(): void {
  next();
  typeName();
  next();
  if (token === T.Less) jump(anglesEnd(start));
  if (token !== T.Equals) throw STOP;
  const to = typeEnd(end);
  if (to === -1) throw STOP;
  jump(to);
  endStatement();
}

/** Takes note of the name of a type. */
function typeName(): void {
  if (blockNames === topNames) typeNames.push(src.slice(start, end));
}

/** From `interface` on. */
function interfaceRest(): void {
  next();
  typeName();
  let i = skipSpace(end);
  if (src.charCodeAt(i) === 60) i = skipSpace(anglesEnd(i));
  if (isExtends(i)) {
    i += 7;
    for (;;) {
      i = typeEnd(i);
      if (i === -1) throw STOP;
      i = skipSpace(i);
      if (src.charCodeAt(i) !== 44) break;
      i++;
    }
  }
  if (src.charCodeAt(i) !== 123) throw STOP;
  jump(balancedEnd(i));
}

/** What comes after `declare`. All of it goes. */
function ambientDeclaration(): void {
  switch (word) {
    case W.Const: case W.Let: case W.Var: case W.Using: {
      const at = skipSpace(end);
      if (isWord("enum", at, wordEnd(at))) break;
      variables();
      endStatement();
      return;
    }
    case W.Function:
      functionRest();
      endStatement();
      return;
    case W.Async:
      next();
      functionRest();
      endStatement();
      return;
    case W.Abstract:
      next();
      classRest();
      return;
    case W.Class:
      classRest();
      return;
    case W.Type:
      typeAlias();
      return;
    case W.Interface:
      interfaceRest();
      return;
    case W.Import:
      importStatement(start, edits);
      return;
  }
  // global {}, module "name" {}, namespace A.B {}, (const) enum E {}
  while (token === T.Name || token === T.Dot || token === T.String) next();
  if (token === T.BraceL) jump(balancedEnd(start));
  else endStatement();
}

/* ------------------------------------------------------------------ */
/*  Imports and exports                                                */
/* ------------------------------------------------------------------ */

/**
 * The names in the braces of an import or export, without the types. True
 * when nothing but types was there.
 */
function specifiers(of: "import" | "import type" | "export" | "export type"): boolean {
  let types = 0;
  let values = 0;
  next();
  while (token !== T.BraceR) {
    const from = start;
    const firstEnd = end;
    let lastName = start;
    let words = 0;
    while (token === T.Name || token === T.String) {
      words++;
      lastName = start;
      next();
    }
    if (words === 0) throw STOP;
    const isType = words % 2 === 0; // `type a`, `type a as b`
    if (of === "import type" || (isType && of === "import")) typeNames.push(src.slice(lastName, lastEnd));
    if (of === "export" && !isType) {
      exportNames.push(src.slice(from, firstEnd));
      exportEdits[exportNames.length - 1] = edits;
      edit(from, from, "");
    }
    if (token === T.Comma) next();
    else if (!tokenIs(T.BraceR)) throw STOP;
    if (isType) {
      types++;
      erase(from, lastEnd);
    } else {
      values++;
      if (of === "export") exportEnds[exportNames.length - 1] = lastEnd;
    }
  }
  next();
  return types > 0 && values === 0;
}

/** `from "x" with {}`, if it is there, and the semicolon. */
function fromClause(): boolean {
  const isFrom = token === T.Name && isWord("from", start, end);
  if (isFrom) next();
  if (isFrom || token === T.String) {
    expect(T.String);
    if (token === T.Name && !newline && (word === W.With || isWord("assert", start, end))) {
      next();
      if (!tokenIs(T.BraceL)) throw STOP;
      jump(balancedEnd(start));
    }
  }
  endStatement();
  return isFrom;
}

function importStatement(from: number, mark: number): boolean {
  const keyword = start;
  const c = peek();
  // import("x"), import.meta
  if (c === 40 || c === 46) return expressionStatement();
  next();
  let typeOnly = false;
  if (token === T.Name && word === W.Type) {
    const at = skipSpace(end);
    const d = src.charCodeAt(at);
    if (d === 123 || d === 42) typeOnly = true;
    else if (isWordStart(d)) {
      // `import type from "x"` imports a value called type
      const to = wordEnd(at);
      const after = src.charCodeAt(skipSpace(to));
      typeOnly = !isWord("from", at, to) || (after !== 34 && after !== 39);
    }
    if (typeOnly) next();
  }
  let binds = false;
  if (token === T.Name) {
    binds = true;
    const name = src.slice(start, end);
    if (typeOnly) typeNames.push(name);
    next();
    if (tokenIs(T.Equals)) {
      edit(keyword, keyword + 6, "var   ");
      next();
      if (isWord("require", start, end) && peek() === 40) assignment();
      else {
        // A.B may be no more than a type, and then it, or even A, isn't there
        edit(start, start, `typeof ${src.slice(start, end)} === "undefined" ? undefined : `);
        next();
        while (tokenIs(T.Dot)) {
          edit(start, end, "?.");
          next();
          next();
        }
      }
      endStatement();
      if (typeOnly) {
        eraseStatement(from, mark);
        return false;
      }
      if (src.charCodeAt(lastEnd - 1) !== 59) edit(lastEnd, lastEnd, ";");
      if (blockNames === topNames) topNames.add(name);
      declared?.push(name);
      return true;
    }
    if (tokenIs(T.Comma)) next();
  }
  if (token === T.Star) {
    binds = true;
    next();
    next();
    if (typeOnly) typeNames.push(src.slice(start, end));
    next();
  } else if (token === T.BraceL && !specifiers(typeOnly ? "import type" : "import")) binds = true;
  const isFrom = fromClause();
  // a module imported for its types only isn't loaded
  if (typeOnly || (isFrom && !binds)) {
    eraseStatement(from, mark);
    return false;
  }
  return true;
}

/** What `export default` or `export =` exports. The edit goes when it's a type. */
function exportedValue(at: number): void {
  const isName = token === T.Name;
  const from = start;
  const to = end;
  assignment();
  const isLast = lastEnd === to;
  endStatement();
  if (!isName || !isLast) return;
  exportNames.push(src.slice(from, to));
  exportEdits[exportNames.length - 1] = at;
  exportEnds[exportNames.length - 1] = to;
}

function exportStatement(from: number, mark: number): boolean {
  const keyword = start;
  next();
  switch (token) {
    case T.Star:
      while (!tokenIs(T.String)) {
        if (tokenIs(T.End)) throw STOP;
        next();
      }
      fromClause();
      return true;
    case T.BraceL: {
      const local = exportNames.length;
      const typesOnly = specifiers("export");
      if (!fromClause()) return true;
      exportNames.length = local;
      if (!typesOnly) return true;
      eraseStatement(from, mark);
      return false;
    }
    case T.Equals:
      edit(keyword, end, "module.exports =");
      next();
      exportedValue(edits - 1);
      return true;
    case T.At:
      decorators();
      return declaration(from, mark);
    case T.Name:
      break;
    default:
      throw STOP;
  }
  switch (word) {
    case W.Default: {
      next();
      if (tokenIs(T.At)) decorators();
      if (token === T.Name) {
        switch (currentWord()) {
          case W.Function: case W.Class:
            return declaration(from, mark);
          case W.Async: case W.Abstract: case W.Interface:
            if (wordFollows()) return declaration(from, mark);
        }
      }
      edit(from, from, "");
      exportedValue(edits - 1);
      return true;
    }
    case W.As: // export as namespace X
      next();
      next();
      next();
      endStatement();
      eraseStatement(from, mark);
      return false;
    case W.Type: {
      const c = peek();
      if (c !== 123 && c !== 42) break;
      next();
      if (tokenIs(T.BraceL)) specifiers("export type");
      else {
        // * as name
        next();
        if (tokenIs(T.Name) && wordIs(W.As)) {
          next();
          next();
        }
      }
      fromClause();
      eraseStatement(from, mark);
      return false;
    }
  }
  if (namespaceObject === "") return declaration(from, mark);

  // in a namespace: declared there, and set on its object
  const isMutable = word === W.Let || word === W.Var;
  const isVariable = isMutable || word === W.Const || word === W.Import;
  const names: string[] = [];
  const outer = declared;
  declared = names;
  erase(keyword, keyword + 6);
  const isValue = declaration(from, mark);
  declared = outer;
  if (isValue) {
    const assign = names.map((name) => isMutable
      ? ` Object.defineProperty(${namespaceObject}, "${name}", { enumerable: true, configurable: true, get: () => ${name}, set: (value) => { ${name} = value; } });`
      : ` ${namespaceObject}.${name} = ${name};`);
    // a `let` may change, so the next block can't take its value
    if (!isMutable) membersOf(namespacePath.slice(0, -1)).push(...names);
    if (names.length > 0) edit(lastEnd, lastEnd, (isVariable && src[lastEnd - 1] !== ";" ? ";" : "") + assign.join(""));
  }
  return isValue;
}

/* ------------------------------------------------------------------ */
/*  Enums and namespaces                                               */
/* ------------------------------------------------------------------ */

function membersOf(path: string): string[] {
  let names = members.get(path);
  if (!names) members.set(path, (names = []));
  return names;
}

/** The name for the object of an enum or namespace, inside its function. */
function objectName(name: string): string {
  if (suffix === "") {
    let n = 1;
    while (src.includes("_" + n)) n++;
    suffix = "_" + n;
  }
  return name + suffix;
}

/**
 * The code around that of an enum or namespace: a function that adds to its
 * object. `from` is where its statement starts, `keyword` where `export` ends.
 */
function objectFunction(name: string, from: number, keyword: number): { open: string; close: string; adds: boolean } {
  // a second one with the name, or one for a class or function, adds to the first
  const adds = blockNames !== null && blockNames.has(name);
  if (!adds) (blockNames ??= new Set()).add(name);
  // `export` once is enough; in a namespace it is gone already
  if (adds && from !== keyword && namespaceObject === "") erase(from, keyword);
  const exported = declared !== null ? `${namespaceObject}.${name}` : "";
  if (exported) membersOf(namespacePath.slice(0, -1)).push(name);
  return {
    // the `;` ends a statement before it that has none
    open: `${adds ? ";" : `var ${name}; `}(function (${objectName(name)}`,
    close: exported
      ? `})(${name} = ${exported} || (${exported} = {})`
      : `})(${name} || (${name} = {})`,
    adds: adds || exported !== "",
  };
}

/** The line breaks in the range. */
const breaksIn = (from: number, to: number): string => blank(from, to).replace(/ /g, "");

// what can't be the name of a constant
const RESERVED = /^(?:arguments|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|eval|export|extends|false|finally|for|function|if|implements|import|in|instanceof|interface|let|new|null|package|private|protected|public|return|static|super|switch|this|throw|true|try|typeof|var|void|while|with|yield)$/;

/**
 * enum E { A, B = "b" } becomes
 * var E; (function (E_1) { var A = 0; E_1["A"] = A; E_1[A] = "A"; var B = "b"; E_1["B"] = B; })(E || (E = {}));
 * The variables let a later member refer to an earlier one.
 */
function enumDeclaration(from: number, keyword: number): void {
  next();
  const name = src.slice(start, end);
  next();
  if (token !== T.BraceL) throw STOP;
  const { open, close, adds } = objectFunction(name, from, keyword);
  const object = objectName(name);
  // this one may refer to the members of an earlier one with the name
  const names = membersOf(namespacePath + name);
  const known = adds && names.length > 0 ? ` var { ${names.join(", ")} } = ${object};` : "";
  edit(keyword, end, `${open}) {${known}${breaksIn(keyword, end)}`);
  next();
  // the value of a member without one: a number, or code
  let auto: number | string = 0;
  while (!tokenIs(T.BraceR)) {
    const at = start;
    let key = src.slice(start, end);
    if (tokenIs(T.BracketL)) {
      // ["name"]
      next();
      key = src.slice(start, end);
      next();
    } else if (!tokenIs(T.Name) && !tokenIs(T.String) && !tokenIs(T.Number)) throw STOP;
    const isQuoted = /^["'`]/.test(key);
    const plain = isQuoted ? key.slice(1, -1) : key;
    const quoted = isQuoted ? key : `"${key}"`;
    const isVariable = /^[A-Za-z_$][\w$]*$/.test(plain) && !RESERVED.test(plain);
    next();
    if (isVariable) names.push(plain);
    const begin = isVariable ? `var ${plain} = ` : `${object}[${quoted}] = `;
    const read = isVariable ? plain : `${object}[${quoted}]`;
    let isString: boolean | null = false;
    if (tokenIs(T.Equals)) {
      edit(at, end, begin + breaksIn(at, end));
      next();
      const value = start;
      const first = currentToken();
      assignment();
      const text = src.slice(value, lastEnd);
      const isSingle = first === T.String && stringEnd(value, src.charCodeAt(value)) === lastEnd;
      isString = isSingle ? true : first === T.String || first === T.Template ? null : /^[-+~]?[\d.][\w.]*$/.test(text) ? false : null;
      const number = Number(text.replace(/_/g, ""));
      auto = isString === false && !Number.isNaN(number) ? number + 1 : `${read} + 1`;
    } else {
      edit(at, lastEnd, begin + auto + breaksIn(at, lastEnd));
      auto = typeof auto === "number" ? auto + 1 : `${read} + 1`;
    }
    const set = isVariable ? ` ${object}[${quoted}] = ${plain};` : "";
    const reverse = `${object}[${read}] = ${quoted};`;
    const to = lastEnd;
    if (tokenIs(T.Comma)) next();
    else if (!tokenIs(T.BraceR)) throw STOP;
    edit(
      to,
      lastEnd,
      `;${set}${isString === true ? "" : isString === false ? ` ${reverse}` : ` if (typeof ${read} !== "string") ${reverse}`}${breaksIn(to, lastEnd)}`,
    );
  }
  edit(start, end, close + ");");
  next();
}

/** From `namespace` or `module` on. */
function namespaceDeclaration(from: number, mark: number): boolean {
  const keyword = start;
  const names: string[] = [];
  do {
    next();
    if (token !== T.Name) throw STOP;
    names.push(src.slice(start, end));
    next();
  } while (tokenIs(T.Dot));
  if (!tokenIs(T.BraceL)) throw STOP;

  const outerObject = namespaceObject;
  const outerPath = namespacePath;
  const outerDeclared = declared;
  const isKnown = blockNames !== null && blockNames.has(names[0]);
  const first = objectFunction(names[0], from, keyword);
  const blockWithName = blockNames;
  let open = "";
  let close = "";
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const path = `${namespaceObject}.${name}`;
    if (i > 0) membersOf(namespacePath.slice(0, -1)).push(name);
    namespacePath += name + ".";
    namespaceObject = objectName(name);
    open += i === 0 ? first.open : ` (function (${namespaceObject}`;
    let end = i === 0 ? first.close : `})(${path} || (${path} = {})`;
    // what an earlier block exports is in scope, unless this one has the name too
    const known = new Set(membersOf(namespacePath.slice(0, -1)));
    if (known.size > 0) {
      open += `, { ${[...known].join(", ")} }) { {`;
      end = `}${end}, ${i === 0 ? name : path}`;
    } else open += ") {";
    close = end + ");" + close;
  }
  edit(keyword, end, open + breaksIn(keyword, end));
  next();
  declared = blockNames = null;
  let hasValues = false;
  while (!tokenIs(T.BraceR)) if (statement()) hasValues = true;
  namespaceObject = outerObject;
  namespacePath = outerPath;
  declared = outerDeclared;
  blockNames = blockWithName;
  edit(start, end, close);
  next();
  if (!hasValues) {
    if (blockNames === topNames) typeNames.push(names[0]);
    if (!isKnown) blockNames?.delete(names[0]);
    eraseStatement(from, mark);
    return false;
  }
  return true;
}
