// Reads what is in a .env file, by the rules of Node's --env-file
// (src/node_dotenv.cc, see THIRD-PARTY-NOTICES.md).

const isSpace = (char: string): boolean => char === " " || char === "\t" || char === "\n";

function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpace(text[start])) start++;
  while (end > start && isSpace(text[end - 1])) end--;
  return text.slice(start, end);
}

// Node keeps the names sorted by their UTF-8 bytes: that is the order of the
// code points
function byCodePoint(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  for (let i = 0; i < left.length && i < right.length; i++) {
    const difference = left[i].codePointAt(0)! - right[i].codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

export function parseEnvFile(text: string): Record<string, string> {
  const found = new Map<string, string>();
  let rest = trim(text.replaceAll("\r", ""));
  // what is left of this line, which is then done
  const takeLine = (): string => {
    const end = rest.indexOf("\n");
    const line = end < 0 ? rest : rest.slice(0, end);
    rest = end < 0 ? "" : rest.slice(end + 1);
    return line;
  };

  while (rest !== "") {
    if (rest[0] === "\n" || rest[0] === "#") {
      takeLine();
      continue;
    }
    const equals = rest.indexOf("=");
    const newline = rest.indexOf("\n");
    if (equals < 0 || (newline >= 0 && newline < equals)) {
      // a line that gives no value
      takeLine();
      rest = trim(rest);
      continue;
    }

    let key = trim(rest.slice(0, equals));
    rest = rest.slice(equals + 1);
    if (rest === "" || rest[0] === "\n") {
      found.set(key, "");
      continue;
    }
    rest = trim(rest);
    if (key === "") continue;
    if (key.startsWith("export ")) key = trim(key.slice(7));

    const quote = rest[0];
    const isQuoted = quote === '"' || quote === "'" || quote === "`";
    const close = isQuoted ? rest.indexOf(quote, 1) : -1;
    if (close >= 0) {
      const value = rest.slice(1, close);
      found.set(key, quote === '"' ? value.replaceAll("\\n", "\n") : value);
      rest = rest.slice(close + 1);
      takeLine();
      continue;
    }
    const line = takeLine();
    // a quote that is never closed belongs to the value, and so does a # after it
    found.set(key, isQuoted ? line : trim(line.split("#", 1)[0]));
    rest = trim(rest);
  }

  const result: Record<string, string> = {};
  for (const key of [...found.keys()].sort(byCodePoint)) result[key] = found.get(key)!;
  return result;
}
