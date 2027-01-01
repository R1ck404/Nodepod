// The name, message and frames of an error, the way V8 puts them in .stack.
export function errorStack(err: Error): string {
  const stack = err.stack ? String(err.stack) : "";
  if (stack === "") return Error.prototype.toString.call(err);
  // Firefox and Safari have only the frames there, as name@file:line:column
  if (!/^[^\n:]*@/.test(stack)) return stack;
  const frames = stack.trimEnd().split("\n").map((frame) => {
    const at = frame.indexOf("@");
    const name = frame.slice(0, Math.max(at, 0));
    const place = frame.slice(at + 1);
    return name ? `    at ${name} (${place})` : `    at ${place}`;
  });
  return [Error.prototype.toString.call(err), ...frames].join("\n");
}

// Chromium completes the message of its own errors after it made the stack: it
// says "Invalid URL" there and "Failed to construct 'URL': Invalid URL" in
// .message, which it leaves enumerable.
export function withFullMessage(stack: string, err: Error): string {
  if (!Object.prototype.propertyIsEnumerable.call(err, "message")) return stack;
  const end = stack.indexOf("\n    at");
  const header = end === -1 ? stack : stack.slice(0, end);
  const start = `${err.name}: `;
  const short = header.slice(start.length);
  return header.startsWith(start) && String(err.message).endsWith(`: ${short}`)
    ? start + err.message + stack.slice(header.length)
    : stack;
}
