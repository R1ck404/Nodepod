// util.MIMEType and util.MIMEParams, by the rules of Node's lib/internal/mime.js
// (see THIRD-PARTY-NOTICES.md).

import { nodeError } from "./argument-errors.js";

const NOT_TOKEN = /[^!#$%&'*+\-.^_`|~A-Za-z0-9]/;
const NOT_QUOTABLE = /[^\t\u0020-~\u0080-\u00FF]/;

const isBlank = (text: string): boolean => !/[^\r\n\t ]/.test(text);

const trimStart = (text: string): string => text.replace(/^[\r\n\t ]+/, "");

function trimEnd(text: string): string {
  let end = text.length;
  while (end > 0 && "\r\n\t ".includes(text[end - 1])) end--;
  return text.slice(0, end);
}

/** Only A-Z: toLowerCase also changes the Kelvin sign, and others. */
const toAsciiLower = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

function syntaxError(part: string, text: string, index: number): TypeError {
  const where = index === -1 ? "" : ` at ${index}`;
  return nodeError(TypeError, "ERR_INVALID_MIME_SYNTAX", `The MIME syntax for a ${part} in "${text}" is invalid${where}`);
}

function requireToken(value: string, part: string, whole = value): void {
  const index = value.search(NOT_TOKEN);
  if (value === "" || index !== -1) throw syntaxError(part, whole, index);
}

/** The value from behind its opening quote, and how much text it took. */
function readQuoted(text: string): { value: string; length: number } {
  let value = "";
  let i = 0;
  for (; i < text.length; i++) {
    if (text[i] === '"') return { value, length: i + 1 };
    // a backslash at the very end stands for itself
    if (text[i] === "\\" && i + 1 < text.length) i++;
    value += text[i];
  }
  return { value, length: i };
}

function readParameters(text: string, into: Map<string, string>): void {
  let rest = text;
  while (!isBlank(rest)) {
    rest = trimStart(rest);
    const nameEnd = rest.search(/[;=]/);
    if (nameEnd === -1) return;
    const name = toAsciiLower(rest.slice(0, nameEnd));
    const hasValue = rest[nameEnd] === "=";
    rest = rest.slice(nameEnd + 1);
    if (!hasValue) continue;
    if (isBlank(rest)) return;

    let value: string;
    if (rest[0] === '"') {
      const quoted = readQuoted(rest.slice(1));
      value = quoted.value;
      // and the character behind the closing quote, whatever it is
      rest = rest.slice(1 + quoted.length + 1);
    } else {
      const end = rest.indexOf(";");
      value = trimEnd(end === -1 ? rest : rest.slice(0, end));
      // without a value the ";" is read as the next, nameless parameter
      rest = end === -1 ? "" : rest.slice(value === "" ? end : end + 1);
      if (value === "") continue;
    }
    if (name !== "" && !NOT_TOKEN.test(name) && !NOT_QUOTABLE.test(value) && !into.has(name)) {
      into.set(name, value);
    }
  }
}

const encode = (value: string): string =>
  value !== "" && !NOT_TOKEN.test(value) ? value : `"${value.replace(/["\\]/g, "\\$&")}"`;

/** Fills a new MIMEParams; set by the class, which alone reaches its map. */
let fillParameters: (params: MIMEParams, text: string) => void;

export class MIMEParams {
  #data = new Map<string, string>();

  static {
    fillParameters = (params, text) => readParameters(text, params.#data);
  }

  delete(name: string): void {
    this.#data.delete(name);
  }

  get(name: string): string | null {
    return this.#data.get(name) ?? null;
  }

  has(name: string): boolean {
    return this.#data.has(name);
  }

  set(name: string, value: string): void {
    name = `${name}`;
    value = `${value}`;
    requireToken(name, "parameter name");
    const index = value.search(NOT_QUOTABLE);
    if (index !== -1) throw syntaxError("parameter value", value, index);
    this.#data.set(name, value);
  }

  *entries(): IterableIterator<[string, string]> {
    yield* this.#data.entries();
  }

  *keys(): IterableIterator<string> {
    yield* this.#data.keys();
  }

  *values(): IterableIterator<string> {
    yield* this.#data.values();
  }

  toString(): string {
    return [...this.#data].map(([name, value]) => `${name}=${encode(value)}`).join(";");
  }

  declare toJSON: () => string;
  declare [Symbol.iterator]: () => IterableIterator<[string, string]>;
}

export class MIMEType {
  #type: string;
  #subtype: string;
  #params = new MIMEParams();

  constructor(input: string) {
    const text = `${input}`;
    const rest = trimStart(text);
    const slash = rest.indexOf("/");
    const type = slash === -1 ? rest : rest.slice(0, slash);
    requireToken(type, "type", text);
    if (slash === -1) throw syntaxError("type", text, -1);
    const semicolon = rest.indexOf(";", slash);
    const subtype = trimEnd(semicolon === -1 ? rest.slice(slash + 1) : rest.slice(slash + 1, semicolon));
    requireToken(subtype, "subtype", text);
    this.#type = toAsciiLower(type);
    this.#subtype = toAsciiLower(subtype);
    if (semicolon !== -1) fillParameters(this.#params, rest.slice(semicolon + 1));
  }

  get type(): string {
    return this.#type;
  }

  set type(value: string) {
    value = `${value}`;
    requireToken(value, "type");
    this.#type = toAsciiLower(value);
  }

  get subtype(): string {
    return this.#subtype;
  }

  set subtype(value: string) {
    value = `${value}`;
    requireToken(value, "subtype");
    this.#subtype = toAsciiLower(value);
  }

  get essence(): string {
    return `${this.#type}/${this.#subtype}`;
  }

  get params(): MIMEParams {
    return this.#params;
  }

  toString(): string {
    const params = this.#params.toString();
    return params ? `${this.essence};${params}` : this.essence;
  }

  declare toJSON: () => string;
}

const hidden = (value: unknown) => ({ value, writable: true, configurable: true });
Object.defineProperties(MIMEParams.prototype, {
  toJSON: hidden(MIMEParams.prototype.toString),
  [Symbol.iterator]: hidden(MIMEParams.prototype.entries),
});
Object.defineProperty(MIMEType.prototype, "toJSON", hidden(MIMEType.prototype.toString));
