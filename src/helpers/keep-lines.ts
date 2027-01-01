// The source transforms (ESM to CommonJS, type stripping, top-level await)
// keep every statement on its line, so a stack trace names the line the file
// has. Generated code goes on the line of what it replaces.

export function countLineBreaks(text: string): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count++;
  return count;
}

/** `replacement`, then the line breaks `original` had and it lacks. */
export function keepLines(original: string, replacement: string): string {
  const missing = countLineBreaks(original) - countLineBreaks(replacement);
  return missing > 0 ? replacement + "\n".repeat(missing) : replacement;
}

/** White space as long as `text`: what comes after it keeps its line and column. */
export function blank(text: string): string {
  return text.replace(/[^\r\n]/g, " ");
}

/** Source without its `#!` line; the line itself stays, empty. */
export function blankShebang(source: string): string {
  if (!source.startsWith("#!")) return source;
  const end = source.indexOf("\n");
  return end === -1 ? "" : source.slice(end);
}
