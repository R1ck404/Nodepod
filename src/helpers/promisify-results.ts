// Callbacks with more than one result: util.promisify() makes an object of them.

const kResultNames = Symbol("customPromisifyArgs");

type AnyFunction = (...args: any[]) => any;

export function nameResults(fn: AnyFunction, names: string[]): void {
  Object.defineProperty(fn, kResultNames, { value: names });
}

export const resultNamesOf = (fn: AnyFunction): string[] | undefined => (fn as any)[kResultNames];
