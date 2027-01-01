// The shortest list of changes between two strings or arrays of strings
// (Myers), as Node's lib/internal/assert/myers_diff.js finds it (see
// THIRD-PARTY-NOTICES.md). For util.diff and the messages of assert.

import { invalidArgType } from "./argument-errors.js";

type Text = string | readonly string[];
/** 1: only in `actual`; -1: only in `expected`; 0: in both. */
export type Change = [operation: -1 | 0 | 1, value: string];

function requireText(value: unknown, name: string): void {
  if (!Array.isArray(value)) {
    if (typeof value !== "string") throw invalidArgType(name, "of type string", value);
    return;
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") throw invalidArgType(`${name}[${i}]`, "of type string", value[i]);
  }
}

/** `util.diff` */
export function diff(actual: Text, expected: Text): Change[] {
  if (actual === expected) return [];
  requireText(actual, "actual");
  requireText(expected, "expected");
  return changesBetween(actual, expected);
}

/** With `ignoresComma`, a line is the same with or without a comma after it. */
export function changesBetween(actual: Text, expected: Text, ignoresComma = false): Change[] {
  const isSame = (a: string, b: string): boolean => a === b || (ignoresComma && (`${a},` === b || a === `${b},`));
  const max = actual.length + expected.length;
  // per diagonal (x - y), how far along `actual` the best path is
  const furthest = new Int32Array(2 * max + 1);
  const steps: Int32Array[] = [];
  const previousDiagonal = (at: Int32Array, diagonal: number, step: number): number =>
    diagonal === -step || (diagonal !== step && at[max + diagonal - 1] < at[max + diagonal + 1])
      ? diagonal + 1
      : diagonal - 1;

  search: for (let step = 0; step <= max; step++) {
    steps.push(furthest.slice());
    for (let diagonal = -step; diagonal <= step; diagonal += 2) {
      const from = previousDiagonal(furthest, diagonal, step);
      let x = furthest[max + from] + (from < diagonal ? 1 : 0);
      while (x < actual.length && x - diagonal < expected.length && isSame(actual[x], expected[x - diagonal])) x++;
      furthest[max + diagonal] = x;
      if (x >= actual.length && x - diagonal >= expected.length) break search;
    }
  }

  // and back from the end
  const changes: Change[] = [];
  let x = actual.length;
  let y = expected.length;
  for (let step = steps.length - 1; step >= 0; step--) {
    const from = previousDiagonal(steps[step], x - y, step);
    const fromX = steps[step][max + from];
    const fromY = fromX - from;
    while (x > fromX && y > fromY) {
      const line = actual[--x];
      const other = expected[--y];
      changes.push([0, ignoresComma && !line.endsWith(",") ? other : line]);
    }
    if (step > 0) changes.push(x > fromX ? [1, actual[--x]] : [-1, expected[--y]]);
  }
  return changes.reverse();
}
