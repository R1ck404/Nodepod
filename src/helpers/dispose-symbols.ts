// `Symbol.dispose` and `Symbol.asyncDispose`, which Node has and not every
// browser. They're added where they're missing, as programs use them too.

function symbolNamed(name: "dispose" | "asyncDispose"): symbol {
  const symbols = Symbol as unknown as Record<string, symbol | undefined>;
  if (!symbols[name]) Object.defineProperty(Symbol, name, { value: Symbol(`Symbol.${name}`) });
  return symbols[name]!;
}

export const disposeSymbol = symbolNamed("dispose") as typeof Symbol.dispose;
export const asyncDisposeSymbol = symbolNamed("asyncDispose") as typeof Symbol.asyncDispose;
