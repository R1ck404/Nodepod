// ScriptEngine — JS execution engine with require(), module resolution,
// ESM-to-CJS conversion, and Node.js polyfills. Runs in the browser.

import { MemoryVolume } from "./memory-volume.js";
import type {
  IScriptEngine,
  ExecutionOutcome,
  EngineConfig,
  LoadedModule,
} from "./engine-types.js";
import type { PackageManifest } from "./types/manifest.js";
import { quickDigest, contentDigest } from "./helpers/digest.js";
import { createImportMeta } from "./helpers/import-meta.js";
import { nameClasses, withName } from "./helpers/class-names.js";
import { LRUCache as _LRUCache } from "./memory-handler.js";
import { bytesToBase64, bytesToHex, decodeShortAscii } from "./helpers/byte-encoding.js";
import { inSyncScope, syncScopeDepth, setSyncPromiseClass } from "./helpers/sync-scope.js";
import { guardExitCallback, guardExitRejection, installPromiseExitGuard } from "./helpers/promise-exit.js";
import { buildFileSystemBridge, FsBridge } from "./polyfills/fs.js";
import * as pathPolyfill from "./polyfills/path.js";
import {
  RESOLVE_EXTENSIONS,
  MAIN_FIELD_EXTENSIONS,
  INDEX_FILES,
  IMPORTS_FIELD_EXTENSIONS,
} from "./constants/config.js";
// a module path's candidate extensions, in probe order
const FILE_EXTENSIONS_WITH_NODE: readonly string[] = [...MAIN_FIELD_EXTENSIONS, ".node"];
import { buildProcessEnv, ProcessObject } from "./polyfills/process.js";
import * as httpPolyfill from "./polyfills/http.js";
import * as outgoingPolyfill from "./polyfills/outgoing-message.js";
import { proxyUrlForFetch } from "./cross-origin.js";
import {
  installFetchHeadersSetCookieParity,
  installNodeFetchClassParity,
  patchFetchNodeAdapterExports,
} from "./polyfills/fetch-response.js";

installFetchHeadersSetCookieParity();
installNodeFetchClassParity();
import * as httpsPolyfill from "./polyfills/https.js";
import * as tcpPolyfill from "./polyfills/net.js";
import eventBusPolyfill from "./polyfills/events.js";
import streamPolyfill from "./polyfills/stream.js";
import * as urlPolyfill from "./polyfills/url.js";
import * as qsPolyfill from "./polyfills/querystring.js";
import * as helpersPolyfill from "./polyfills/util.js";
import * as ttyPolyfill from "./polyfills/tty.js";
import * as osPolyfill from "./polyfills/os.js";
import * as hashingPolyfill from "./polyfills/crypto.js";
import * as compressionPolyfill from "./polyfills/zlib.js";
import * as dnsPolyfill from "./polyfills/dns.js";
import bufferPolyfill, { Buffer as NodeBuffer } from "./polyfills/buffer.js";
// Descriptor for a Proxy that forwards to `source` over an empty target. The
// target never has the property, so reporting it non-configurable breaks the
// Proxy invariant and throws. ES module namespaces (the lazily imported
// child_process polyfill) and esbuild's __export getters are non-configurable,
// and esbuild's __toESM reads every descriptor (zx: `'getOwnPropertyDescriptor'
// on proxy: trap reported non-configurability for property 'ShellProcess'`).
function forwardedDescriptor(
  source: object,
  prop: string | symbol,
): PropertyDescriptor | undefined {
  const desc = Object.getOwnPropertyDescriptor(source, prop);
  if (desc) desc.configurable = true;
  return desc;
}

// child_process is lazy-loaded to avoid pulling in the shell at import time
let _shellExecPolyfill: any = null;
let _initShellExec: ((vol: any) => void) | null = null;
const shellExecProxy = new Proxy({} as any, {
  get(_target, prop) {
    if (!_shellExecPolyfill) return undefined;
    return _shellExecPolyfill[prop];
  },
  ownKeys() {
    if (!_shellExecPolyfill) return [];
    return Reflect.ownKeys(_shellExecPolyfill);
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (!_shellExecPolyfill) return undefined;
    return forwardedDescriptor(_shellExecPolyfill, prop);
  },
  has(_target, prop) {
    if (!_shellExecPolyfill) return false;
    return prop in _shellExecPolyfill;
  },
});

// Set eagerly so require('child_process') works sync in workers.
// The async .then() in the constructor fires too late for top-level require() calls.
export function setChildProcessPolyfill(mod: any): void {
  _shellExecPolyfill = mod;
  _initShellExec = mod.initShellExec;
}
import { getProxyInstance } from "./request-proxy.js";
import * as watcherPolyfill from "./polyfills/chokidar.js";
import * as wsPolyfill from "./polyfills/ws.js";
import * as macEventsPolyfill from "./polyfills/fsevents.js";
import * as scannerPolyfill from "./polyfills/readdirp.js";
import * as moduleSysPolyfill from "./polyfills/module.js";
import * as perfPolyfill from "./polyfills/perf_hooks.js";
import * as threadPoolPolyfill from "./polyfills/worker_threads.js";
import * as esbuildPolyfill from "./polyfills/esbuild.js";
import * as rollupPolyfill from "./polyfills/rollup.js";
import * as v8Polyfill from "./polyfills/v8.js";
import * as lineReaderPolyfill from "./polyfills/readline.js";
import * as tlsPolyfill from "./polyfills/tls.js";
import * as http2Polyfill from "./polyfills/http2.js";
import * as clusterPolyfill from "./polyfills/cluster.js";
import * as udpPolyfill from "./polyfills/dgram.js";
import * as vmPolyfill from "./polyfills/vm.js";
import * as debugPolyfill from "./polyfills/inspector.js";
import * as asyncCtxPolyfill from "./polyfills/async_hooks.js";
import * as domainPolyfill from "./polyfills/domain.js";
import * as tracePolyfill from "./polyfills/diagnostics_channel.js";
import * as consolePolyfill from "./polyfills/console.js";
import * as replPolyfill from "./polyfills/repl.js";
import * as testPolyfill from "./polyfills/test.js";
import * as traceEventsPolyfill from "./polyfills/trace_events.js";
import * as wasiPolyfill from "./polyfills/wasi.js";
import * as seaPolyfill from "./polyfills/sea.js";
import * as sqlitePolyfill from "./polyfills/sqlite.js";
import * as quicPolyfill from "./polyfills/quic.js";
import * as lightningcssPolyfill from "./polyfills/lightningcss.js";
import { createNapiWorkerFactory, isNapiWasiWorkerScript } from "./helpers/napi-wasm-worker.js";
import {
  promises as streamPromises,
  Readable,
  Writable,
  Duplex,
  Transform,
  PassThrough,
} from "./polyfills/stream.js";
import { promises as dnsPromises } from "./polyfills/dns.js";
import { promises as readlinePromises } from "./polyfills/readline.js";

import assertPolyfill from "./polyfills/assert.js";
import stringDecoderPolyfill from "./polyfills/string_decoder.js";
import timersPolyfill from "./polyfills/timers.js";
import { promises as timersPromises } from "./polyfills/timers.js";
import * as punycodePolyfill from "./polyfills/punycode.js";
import constantsPolyfill from "./polyfills/constants.js";
import {
  resolve as resolveExports,
  imports as resolveImports,
} from "resolve.exports";
import {
  esmToCjs,
  applyPatches,
  collectEsmCjsPatches,
  hasTopLevelAwait,
  stripTopLevelAwait,
  topLevelParser,
} from "./syntax-transforms.js";
import {
  getCachedModule,
  cloneCachedModule,
  precompileWasm,
  compileWasmInWorker,
  registerCompiledModule,
  PRECOMPILE_THRESHOLD,
} from "./helpers/wasm-cache.js";
import {
  buildCdnWasmUrl,
  resolveWasmAssetPath,
} from "./helpers/wasm-cdn.js";
import { getRegistry } from "./helpers/event-loop.js";
import { invalidArgType, nodeError, requireString } from "./helpers/argument-errors.js";
import { parseEnvFile } from "./helpers/env-file.js";
import { findPackageJSON } from "./helpers/find-package-json.js";
import * as acorn from "acorn";
import { isTypeScriptFile, stripTypeScript } from "./strip-typescript.js";
import {
  lexModule,
  hasStaticModuleSyntax,
  patchDynamicImports,
} from "./helpers/module-lexer.js";
import { blankShebang, keepLines } from "./helpers/keep-lines.js";
import { findLateAssignments } from "./helpers/late-assignments.js";
import { importedFrom, isModuleNamespace, startNamespace } from "./helpers/module-namespace.js";
import { followExports, liveExporter, makeLive, updateImporter } from "./helpers/live-bindings.js";

// CSS files must never go through stripTypeScript
function isCSSFile(filename: string): boolean {
  const clean = filename.split("?")[0];
  if (
    clean.endsWith(".css") ||
    clean.endsWith(".scss") ||
    clean.endsWith(".sass") ||
    clean.endsWith(".less") ||
    clean.endsWith(".styl") ||
    clean.endsWith(".stylus") ||
    clean.endsWith(".postcss")
  )
    return true;
  if (filename.includes("type=style")) return true;
  if (/lang[.=](?:css|scss|sass|less|styl|stylus|postcss)/.test(filename))
    return true;
  return false;
}

// Fallback heuristic when filename doesn't indicate TS
function looksLikeTypeScript(source: string): boolean {
  return (
    /\b(?:interface|type)\s+\w+/.test(source) ||
    /:\s*(?:string|number|boolean|void|any|never|unknown|Record|Array|Promise)\b/.test(
      source,
    ) ||
    /(?:as\s+(?:string|number|boolean|any|const)\b)/.test(source)
  );
}

// ── AST walk helper ──
function traverseAst(node: any, visitor: (n: any) => void): void {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") visitor(node);
  for (const key in node) {
    if (
      key === "type" ||
      key === "start" ||
      key === "end" ||
      key === "loc" ||
      key === "range"
    )
      continue;
    const val = node[key];
    if (val && typeof val === "object") {
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const item = val[i];
          if (item && typeof item === "object" && typeof item.type === "string")
            traverseAst(item, visitor);
        }
      } else if (typeof val.type === "string") {
        traverseAst(val, visitor);
      }
    }
  }
}

// ── Dynamic import regex fallback ──
function rewriteDynamicImportsRegex(source: string): string {
  return source.replace(/(?<![.$\w])import\s*\(/g, "__asyncLoad(");
}

// ── ESM → CJS conversion ──
function convertModuleSyntax(
  source: string,
  filePath: string,
  moduleExportName = "module",
): string {
  return convertModuleSyntaxDetailed(source, filePath, moduleExportName).code;
}

// ESM can legally declare/import `module`. Pure default exports historically
// compiled to `module.exports`, which then wrote to that user binding instead
// of the CommonJS module record. Keep the generated binding out of the source
// namespace and use it consistently in both the transform and wrapper.
function pickModuleExportName(source: string): string {
  const base = "__nodepodModule";
  let candidate = base;
  let suffix = 0;
  while (source.includes(candidate)) {
    suffix++;
    candidate = `${base}_${suffix}`;
  }
  return candidate;
}

// Static imports and re-exports of a module the engine converts load through
// this binding (declared by buildModuleWrapper): a name the source can't
// hold, like the module binding it derives from.
function importCallName(moduleExportName: string): string {
  return `${moduleExportName}_import`;
}

/** Specifiers of a converted module's static imports and re-exports, in order. */
function staticImportsOf(code: string, moduleExportName: string): string[] {
  const call = importCallName(moduleExportName) + "(";
  if (!code.includes(call)) return [];
  const specs: string[] = [];
  // the conversion writes each specifier with JSON.stringify
  const re = new RegExp(`\\b${importCallName(moduleExportName)}\\(("(?:[^"\\\\\\n]|\\\\.)*")\\)`, "g");
  for (const m of code.matchAll(re)) specs.push(JSON.parse(m[1]));
  return specs;
}

// Modules evaluating asynchronously: ones with top-level await loaded by an
// import that can wait for them, and the modules importing those. Whoever
// imports one waits for this before running its own body.
const pendingEvaluations = new WeakMap<ModuleRecord, Promise<void>>();

/** Thrown by a static import of a module still evaluating (see runModuleBody). */
class ImportPending {
  constructor(readonly ready: Promise<void>) {}
}

/**
 * Runs a module body whose static imports may evaluate asynchronously. An
 * import of a module still evaluating stops the body (ImportPending; imports
 * are its first statements, after only the hoisted function exports cyclic
 * importers rely on), the rest of its imports load, and once they are done
 * the body runs again, finding them all evaluated. Null when the body
 * finished synchronously.
 */
function runModuleBody(
  evaluate: () => unknown,
  isAsync: boolean,
  loadImports: () => Promise<void> | null,
): Promise<void> | null {
  let wait: Promise<void> | null = null;
  if (!isAsync) {
    try {
      evaluate();
      return null;
    } catch (err) {
      if (!(err instanceof ImportPending)) throw err;
      wait = loadImports() ?? err.ready;
    }
  }
  return (async () => {
    for (;;) {
      if (wait) await wait;
      try {
        await evaluate();
        return;
      } catch (err) {
        if (!(err instanceof ImportPending)) throw err;
        wait = loadImports() ?? err.ready;
      }
    }
  })();
}

function convertModuleSyntaxDetailed(
  source: string,
  filePath: string,
  moduleExportName = "module",
): { code: string; hasTLA: boolean } {
  if (!/\bimport\b|\bexport\b/.test(source)) {
    return { code: source, hasTLA: hasTopLevelAwait(source) };
  }
  try {
    return convertViaAst(source, filePath, moduleExportName);
  } catch (astErr) {
    _nativeConsole.warn(
      "[convertModuleSyntax] AST parse failed for",
      filePath,
      "falling back to regex:",
      astErr instanceof Error ? astErr.message : String(astErr),
    );
    const code = convertViaRegex(source, filePath, moduleExportName);
    return { code, hasTLA: hasTopLevelAwait(code) };
  }
}

function convertViaAst(
  source: string,
  filePath: string,
  moduleExportName: string,
): { code: string; hasTLA: boolean } {
  // collect import.meta and import() patches: the lexer finds them in one
  // tokenizer pass, where walking every node of the AST cost about as much
  // again as a large chunk's parse
  const lexed = source.length <= LEXER_MAX_CHARS ? lexModule(source) : null;
  const ast = (lexed ? topLevelParser() : acorn.Parser).parse(source, {
    ecmaVersion: "latest",
    sourceType: "module",
  }) as any;
  const patches: Array<[number, number, string]> = [];

  if (lexed) {
    for (const imp of lexed[0]) {
      if (imp.d === -2) patches.push([imp.ss, imp.se, "import_meta"]);
      else if (imp.t === 2 && imp.d > -1) patches.push([imp.ss, imp.ss + 6, "__asyncLoad"]);
    }
  } else {
    traverseAst(ast, (node: any) => {
      if (
        node.type === "MetaProperty" &&
        node.meta?.name === "import" &&
        node.property?.name === "meta"
      ) {
        patches.push([node.start, node.end, "import_meta"]);
      }
      if (node.type === "ImportExpression") {
        patches.push([node.start, node.start + 6, "__asyncLoad"]);
      }
    });
  }

  const hasImportDecl = ast.body.some(
    (n: any) => n.type === "ImportDeclaration",
  );
  const hasExportDecl = ast.body.some((n: any) => n.type?.startsWith("Export"));

  // collect ESM→CJS patches from the same AST (no second parse)
  if (hasImportDecl || hasExportDecl) {
    collectEsmCjsPatches(ast, source, patches, {
      exportTarget: `${moduleExportName}.exports`,
      importCall: moduleExportName === "module" ? undefined : importCallName(moduleExportName),
      liveImports: true,
    });
  }

  // apply all patches in one pass
  let output = applyPatches(source, patches);

  // (one that only imports may still be CommonJS for the rest)
  if (hasExportDecl || (hasImportDecl && !/\bexports\b/.test(source))) {
    // wrapper sets __esModule in outer scope (see ESM_SENTINEL). doing it
    // here breaks if user code shadows Object (eg typebox 1.x). #56
    output = ESM_SENTINEL + output;
  }

  // .mjs files with `const require = createRequire(...)` hit TDZ after esmToCjs
  output = demoteLexicalRequire(output);

  return {
    code: output,
    hasTLA: RE_AWAIT_WORD.test(source) && moduleAstHasTopLevelAwait(ast),
  };
}

// Top-level await in a module AST. Function bodies are skipped outright: in
// module code `await` inside any non-async function is a parse error, and
// inside an async one it isn't top level, so only statements outside
// functions can hold it. Most of a module's code sits in functions, which
// makes this a small fraction of a full walk.
function moduleAstHasTopLevelAwait(ast: any): boolean {
  let found = false;
  const walk = (node: any): void => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    switch (node.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return;
      case "AwaitExpression":
        found = true;
        return;
      case "ForOfStatement":
        if (node.await) {
          found = true;
          return;
        }
        break;
      default:
        if (typeof node.type !== "string") return;
    }
    for (const key in node) {
      if (key === "type" || key === "start" || key === "end") continue;
      const value = node[key];
      if (value && typeof value === "object") walk(value);
    }
  };
  walk(ast);
  return found;
}

// stamped by convertModuleSyntax, stripped by buildModuleWrapper. #56
const ESM_SENTINEL = "/*@nodepod-esm*/\n";

/**
 * Whether a file is an ES module, going by its converted code. One without
 * imports and exports is when its name or package says so (`byDefault`).
 */
function isEsModule(code: string, filename: string, byDefault = false): boolean {
  return (
    code.startsWith(ESM_SENTINEL) ||
    ((filename.endsWith(".mjs") || (byDefault && !filename.endsWith(".cjs"))) && !/\bexports\b/.test(code))
  );
}

const RE_AWAIT_WORD = /\bawait\b/;
// `await (x)` / `await [x]` at the start of a line, outside any function:
// sloppy-mode script parses it as a call of a function named await, so
// nothing flags it; the full path detects and strips top-level await
const RE_TOPLEVEL_AWAIT_CALL = /^(?:(?:const|let|var)\s+[\w$]+\s*=\s*|[\w$.]+\s*=\s*)?await\s*[([]/m;
// the lexer's memory grows to about 4 bytes per source char and stays at
// its peak: bigger sources take the AST path (their parse is transient)
const LEXER_MAX_CHARS = 2_000_000;

declare const __NODEPOD_BUILD_ID__: string | undefined;

// Transform caches store this instead of code when the transform left the
// source unchanged (most CommonJS in node_modules): the loader has the source
// in hand already, so a second copy would only cost memory and transfer.
// transform flags: 1 top-level await, 2 lexer fast path, 4 the transform
// left the source as it was (no code stored)
const FLAG_SAME_AS_SOURCE = 4;
// a cached transform is one string: a flags character, then the code
const CACHED_FLAGS_BASE = 0x30;
function encodeCachedTransform(code: string | null, hasTLA: boolean, fast: boolean): string {
  const flags = (hasTLA ? 1 : 0) | (fast ? 2 : 0) | (code === null ? FLAG_SAME_AS_SOURCE : 0);
  return String.fromCharCode(CACHED_FLAGS_BASE + flags) + (code ?? "");
}

// ── Shared transform store (see threading/transform-store.ts) ──

type SharedTransformClient = {
  loadPack(scope: string): Array<[string, string, number]>;
  put(scope: string, key: string, code: string, flags: number): void;
};

function getSharedTransformClient(): SharedTransformClient | null {
  return (
    (globalThis as { __nodepodSharedTransforms?: SharedTransformClient })
      .__nodepodSharedTransforms ?? null
  );
}

// packs fetched over each client (one per process); entries are handed out
// once (each module loads once per process) so a pack's strings don't
// outlive their use
const _sharedPacks = new WeakMap<SharedTransformClient, Map<string, Map<string, [string, number]>>>();
// the entries a process never takes (modules of a package it doesn't load)
// are dropped once it stops loading modules; a later load asks again
const SHARED_PACK_IDLE_MS = 5000;
const _sharedPackRelease = new WeakMap<SharedTransformClient, { timer: ReturnType<typeof setTimeout>; at: number }>();

function scheduleSharedPackRelease(client: SharedTransformClient): void {
  const now = Date.now();
  const pending = _sharedPackRelease.get(client);
  if (pending && now - pending.at < 1000) return;
  if (pending) clearTimeout(pending.timer);
  const timer = setTimeout(() => {
    _sharedPackRelease.delete(client);
    _sharedPacks.delete(client);
  }, SHARED_PACK_IDLE_MS);
  // in process workers setTimeout is the node timers polyfill: this timer
  // must not keep the process alive
  (timer as unknown as { unref?: () => void }).unref?.();
  _sharedPackRelease.set(client, { timer, at: now });
}

function takeSharedTransform(
  client: SharedTransformClient,
  scope: string,
  key: string,
): [string, number] | null {
  scheduleSharedPackRelease(client);
  let packs = _sharedPacks.get(client);
  if (!packs) _sharedPacks.set(client, (packs = new Map()));
  let pack = packs.get(scope);
  if (!pack) {
    pack = new Map();
    for (const [k, code, flags] of client.loadPack(scope)) pack.set(k, [code, flags]);
    packs.set(scope, pack);
  }
  const hit = pack.get(key);
  if (!hit) return null;
  pack.delete(key);
  return hit;
}

// Digest of the transform implementation itself: persisted transforms made
// by different transform code never match.
let _transformSalt: string | null = null;
function transformSalt(): string {
  if (_transformSalt === null) {
    // the build id changes with every build (a helper not listed below may
    // change); the digest covers unbundled runs such as tests
    const build = typeof __NODEPOD_BUILD_ID__ === "string" ? __NODEPOD_BUILD_ID__ : "dev";
    _transformSalt = build + "." + quickDigest(
      [
        convertModuleSyntaxDetailed,
        convertViaAst,
        topLevelParser,
        convertViaRegex,
        collectEsmCjsPatches,
        findLateAssignments,
        applyPatches,
        demoteLexicalRequire,
        pickModuleExportName,
        fastCommonJsTransform,
        patchDynamicImports,
        stripTypeScript,
        keepLines,
      ]
        .map(String)
        .join("|"),
    );
  }
  return _transformSalt;
}

/**
 * Loader fast path for CommonJS: when the lexer finds no static
 * import/export, the module only needs `import()` / `import.meta` rewritten,
 * which the lexer's positions give directly. Returns null when the module
 * needs the full AST transform: it has module syntax, or it lives in an ESM
 * context (.mjs, `"type": "module"`) and may use top-level await.
 */
function fastCommonJsTransform(
  code: string,
  filePath: string,
  isTypeModuleDir: (dir: string) => boolean,
): string | null {
  if (code.length > LEXER_MAX_CHARS) return null;
  // .cts may keep import/export after type stripping: check it like .js
  const explicitCjs = filePath.endsWith(".cjs");
  if (!explicitCjs && RE_AWAIT_WORD.test(code)) {
    if (/\.m[jt]s$/.test(filePath)) return null;
    if (isTypeModuleDir(pathPolyfill.dirname(filePath))) return null;
    if (RE_TOPLEVEL_AWAIT_CALL.test(code)) return null;
  }
  const lexed = lexModule(code);
  if (!lexed) return null;
  if (!explicitCjs && hasStaticModuleSyntax(lexed)) return null;
  return patchDynamicImports(code, lexed);
}

// Demote `const/let require =` to plain assignment to avoid TDZ with esmToCjs-generated require() calls
function demoteLexicalRequire(code: string): string {
  if (!/\b(?:const|let)\s+require\s*=/.test(code)) return code;
  return code.replace(/\b(const|let)\s+(require)\s*=/g, (match) => keepLines(match, "require ="));
}

// A host DOM must stay hidden from Node guest modules. Workers and headless
// hosts have none: leave those names unbound so a guest-created jsdom remains
// visible even to functions defined before globalThis.document was assigned.
const HOST_HAS_BROWSER_GLOBALS =
  typeof globalThis.window !== "undefined" || typeof globalThis.document !== "undefined";

// What a compiled module is called with, in order.
const WRAPPER_ARGS = [
  "$exports",
  "$require",
  "$module",
  "$filename",
  "$dirname",
  "$process",
  "$console",
  "$importMeta",
  "$asyncLoad",
  "$syncAwait",
  "$syncAwaitFn",
  "$SyncPromise",
];
const WRAPPER_ARGS_DECLARATION = `var ${WRAPPER_ARGS.map((name, i) => `${name} = arguments[${i}]`).join(", ")};`;

// Names the compiled code in stack traces and devtools. V8 ignores a
// sourceURL with whitespace in it.
function sourceUrlComment(filename: string): string {
  return `//# sourceURL=${filename.replace(/\s/g, encodeURIComponent)}`;
}

/**
 * Builds the function that sandboxes user code with shimmed globals. Called
 * with WRAPPER_ARGS, it returns the module's body, bound to its `this`: the
 * engine calls that itself, so no frame of the wrapper shows in a stack.
 *
 * The code comes first, on line 1, and what it needs in scope after it: line
 * numbers in stack traces are then those of the file. Columns are too, except
 * on the first line, which starts after the wrapper's opening (as it did in
 * Node before compileFunction).
 */
function buildModuleWrapper(
  code: string,
  sourceName: string,
  opts: {
    async?: boolean;
    useNativePromise?: boolean;
    includeViteVars?: boolean;
    hideBrowserGlobals?: boolean;
    wasmHelpers?: boolean;
    moduleExportName?: string;
  } = {},
): string {
  const {
    async: isAsync = false,
    useNativePromise = false,
    includeViteVars = true,
    hideBrowserGlobals = HOST_HAS_BROWSER_GLOBALS,
    wasmHelpers = false,
    moduleExportName,
  } = opts;

  const promiseVar = useNativePromise ? "globalThis.Promise" : "$SyncPromise";
  const fnKeyword = isAsync ? "async function" : "function";
  const body = `${moduleExportName ?? "__nodepodModule"}_body`;

  // strip sentinel, emit __esModule in outer scope below
  const isEsmModule = code.startsWith(ESM_SENTINEL);
  if (isEsmModule) code = code.slice(ESM_SENTINEL.length);

  let vars = `${WRAPPER_ARGS_DECLARATION}
var exports = $exports;
var require = $require;
var module = $module;
${moduleExportName ? `var ${moduleExportName} = $module;\nvar ${importCallName(moduleExportName)} = $require.esm || $require;\n` : ""}var __filename = $filename;
var __dirname = $dirname;
`;
  if (includeViteVars) {
    vars += `var __vite_injected_original_filename = $filename;
var __vite_injected_original_dirname = $dirname;
var __vite_injected_original_import_meta_url = "file://" + $filename;
`;
  }
  vars += `var process = $process;
var console = $console;
var import_meta = $importMeta;
var __asyncLoad = $asyncLoad;
var __liveImport = $require && $require.__liveImport;
var Function = ($asyncLoad && $asyncLoad.Function) || globalThis.Function;
var __syncAwait = $syncAwait;
var __syncAwaitFn = $syncAwaitFn;
var __asyncBody = $syncAwaitFn && $syncAwaitFn.asyncBody;
var Promise = ${promiseVar};
var global = globalThis;
`;
  if (hideBrowserGlobals) {
    vars += `var document = undefined;
var window = undefined;
var HTMLElement = undefined;
`;
  }
  vars += `globalThis.process = $process;
globalThis.console = $console;
globalThis.require = $require;
global.process = $process;
global.console = $console;
global.require = $require;
`;
  if (wasmHelpers) {
    vars += `async function __wasmCompile(bytes) { return WebAssembly.compile(bytes); }
async function __wasmInstantiate(moduleOrBytes, imports) {
  var mod = moduleOrBytes;
  if (moduleOrBytes instanceof ArrayBuffer || ArrayBuffer.isView(moduleOrBytes)) {
    mod = await WebAssembly.compile(moduleOrBytes);
  }
  var result = await WebAssembly.instantiate(mod, imports);
  return result.instance || result;
}
`;
  }
  if (isEsmModule) {
    // runs in outer scope, before the function that holds user code
    vars += `Object.defineProperty($exports, "__esModule", { value: true });
`;
  }

  // - the array pattern: V8 names the functions in the code after what they are
  //   assigned to, which includes the variable of a plain `var body = ...`
  // - the parentheses: V8 compiles the function right away, in one parse
  // - its name: frames of CommonJS code read `Object.<anonymous>`, as Node's do
  return `(function() {var [${body}] = [(${fnKeyword}() {${code}
})];
${vars}Object.defineProperty(${body}, "name", { value: "${isEsmModule ? "" : "Object."}<anonymous>" });
return ${body}.bind(${isEsmModule ? "this" : "$exports"});
})
${sourceUrlComment(sourceName)}`;
}

/**
 * Replace import.meta references without touching string/template/comment
 * contents. The naive /\bimport\.meta\b/g fallback corrupts Vite's own
 * guards like code.includes("import.meta.glob"), which then skips the
 * compile-time glob expand and leaves a runtime .glob() call.
 */
function replaceImportMetaOutsideLiterals(
  source: string,
  replace: (matched: string) => string,
): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : "";

    // line comment
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? len : end;
      out += source.slice(i, stop);
      i = stop;
      continue;
    }
    // block comment
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      out += source.slice(i, stop);
      i = stop;
      continue;
    }
    // string / template literal
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (source[j] === quote) {
          j++;
          break;
        }
        // template: skip ${ ... } with naive depth so nested braces in
        // expressions don't truncate the literal early
        if (quote === "`" && source[j] === "$" && source[j + 1] === "{") {
          j += 2;
          let depth = 1;
          while (j < len && depth > 0) {
            if (source[j] === "\\") {
              j += 2;
              continue;
            }
            if (source[j] === '"' || source[j] === "'") {
              const q = source[j++];
              while (j < len) {
                if (source[j] === "\\") {
                  j += 2;
                  continue;
                }
                if (source[j] === q) {
                  j++;
                  break;
                }
                j++;
              }
              continue;
            }
            if (source[j] === "{") depth++;
            else if (source[j] === "}") depth--;
            j++;
          }
          continue;
        }
        j++;
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }

    if (
      ch === "i" &&
      source.startsWith("import.meta", i) &&
      (i === 0 || !/[\w$]/.test(source[i - 1]!))
    ) {
      const after = i + "import.meta".length;
      if (after >= len || !/[\w$]/.test(source[after]!)) {
        // longest suffix first
        if (source.startsWith("import.meta.filename", i)) {
          out += replace("import.meta.filename");
          i += "import.meta.filename".length;
          continue;
        }
        if (source.startsWith("import.meta.dirname", i)) {
          out += replace("import.meta.dirname");
          i += "import.meta.dirname".length;
          continue;
        }
        if (source.startsWith("import.meta.url", i)) {
          out += replace("import.meta.url");
          i += "import.meta.url".length;
          continue;
        }
        out += replace("import.meta");
        i += "import.meta".length;
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

function convertViaRegex(
  source: string,
  filePath: string,
  moduleExportName: string,
): string {
  let output = source;
  const dir = pathPolyfill.dirname(filePath);
  output = replaceImportMetaOutsideLiterals(output, (matched) => {
    if (matched === "import.meta.url") return `"file://${filePath}"`;
    if (matched === "import.meta.dirname") return `"${dir}"`;
    if (matched === "import.meta.filename") return `"${filePath}"`;
    // Keep the identifier form so the module wrapper's $importMeta binding
    // (url/dirname/filename/resolve/main) is what user code sees — same as AST.
    return "import_meta";
  });
  output = rewriteDynamicImportsRegex(output);

  const hasImport = /\bimport\s+[\w{*'"]/m.test(source);
  const hasExport =
    /\bexport\s+(?:default|const|let|var|function|class|{|\*)/m.test(source);
  if (hasImport || hasExport) {
    output = esmToCjs(output, {
      exportTarget: `${moduleExportName}.exports`,
      liveImports: true,
    });
    if (hasExport) {
      // see ESM_SENTINEL above. #56
      output = ESM_SENTINEL + output;
    }
  }

  output = demoteLexicalRequire(output);

  return output;
}

// ── fetch body lifetime ──
// A fetch() Handle covers the request until headers arrive. Reading the body
// afterwards (`await r.text()`, `.json()`, a reader loop) completes from
// browser tasks that no tracked Handle refs, so a script whose last live work
// is a body read would be judged drained and exit before the bytes land.
// Node keeps the socket alive until the body is consumed; mirror that by
// holding a Handle for the duration of each body-consuming call. Nothing is
// registered while the body sits unread, so a script that only inspects
// `r.status` still exits promptly.
const BODY_CONSUMERS = ["text", "json", "arrayBuffer", "blob", "bytes", "formData"] as const;

function trackFetchBodyConsumption(resp: Response): Response {
  if (!resp || typeof resp !== "object" || !resp.body) return resp;
  const define = (target: object, name: string, value: unknown) => {
    try {
      Object.defineProperty(target, name, {
        configurable: true,
        writable: true,
        value,
      });
    } catch {
      /* frozen/exotic response: leave native behavior */
    }
  };
  const holdUntilSettled = <T>(p: Promise<T>): Promise<T> => {
    const handle = getRegistry().register("FetchRequest");
    return p.then(
      (v) => {
        handle.close();
        return v;
      },
      (e) => {
        handle.close();
        throw e;
      },
    );
  };
  for (const name of BODY_CONSUMERS) {
    const orig = (resp as unknown as Record<string, unknown>)[name];
    if (typeof orig !== "function") continue;
    define(resp, name, function (this: Response, ...args: unknown[]) {
      return holdUntilSettled(
        (orig as (...a: unknown[]) => Promise<unknown>).apply(this, args),
      );
    });
  }
  // clone(): the copy gets its own tracking.
  const origClone = resp.clone;
  if (typeof origClone === "function") {
    define(resp, "clone", function (this: Response) {
      return trackFetchBodyConsumption(origClone.call(this));
    });
  }
  // Manual streaming: a reader or pipe holds the Handle until the stream
  // closes, errors, or is cancelled.
  const body = resp.body;
  const origGetReader = body.getReader;
  if (typeof origGetReader === "function") {
    define(body, "getReader", function (this: ReadableStream, ...args: unknown[]) {
      const reader = (origGetReader as (...a: unknown[]) => ReadableStreamDefaultReader).apply(this, args);
      const handle = getRegistry().register("FetchRequest");
      const release = () => handle.close();
      reader.closed.then(release, release);
      return reader;
    });
  }
  const origPipeTo = body.pipeTo;
  if (typeof origPipeTo === "function") {
    define(body, "pipeTo", function (this: ReadableStream, ...args: unknown[]) {
      return holdUntilSettled(
        (origPipeTo as (...a: unknown[]) => Promise<void>).apply(this, args),
      );
    });
  }
  return resp;
}

// ── fetch() → virtual server ──

interface LoopbackTarget {
  port: number;
  path: string;
}

function parseLoopbackHttpUrl(url: string): LoopbackTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!httpPolyfill.isLoopbackHostname(parsed.hostname)) return null;
  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (!Number.isFinite(port) || port <= 0) return null;
  return { port, path: parsed.pathname + parsed.search };
}

const MAX_LOCAL_REDIRECTS = 20;

/**
 * Serve a fetch() aimed at a loopback port from the virtual server bound to
 * it. Resolves `null` when nothing listens there so the caller can fall back
 * to the network. Follows same-loopback redirects like a real fetch would.
 */
async function fetchVirtualServer(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  target: LoopbackTarget,
): Promise<Response | null> {
  // clone a Request input: reading its body here would leave the caller's
  // Request used, and the network fallback still has to send it
  const request = new Request(input instanceof Request ? input.clone() : input, init);
  const method = request.method.toUpperCase();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > 0) body = NodeBuffer.from(bytes);
  }
  const redirectMode = request.redirect ?? "follow";

  let current = target;
  let currentMethod = method;
  let currentBody = body;
  for (let hop = 0; hop <= MAX_LOCAL_REDIRECTS; hop++) {
    if (!headers.host) headers.host = `localhost:${current.port}`;
    const result = await httpPolyfill.dispatchLocalRequest(
      current.port,
      currentMethod,
      current.path,
      headers,
      currentBody,
    );
    if (!result) return hop === 0 ? null : Response.error();

    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(result.headers ?? {})) {
      if (Array.isArray(value)) {
        for (const item of value) responseHeaders.append(key, String(item));
      } else if (value != null) {
        responseHeaders.append(key, String(value));
      }
    }
    // Response() rejects statuses outside 200-599; anything else from a
    // virtual server is a protocol error, report it as a bad gateway
    const rawStatus = result.statusCode || 200;
    const status = rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 502;
    const location = responseHeaders.get("location");
    const isRedirect = [301, 302, 303, 307, 308].includes(status) && !!location;
    if (isRedirect && redirectMode === "follow") {
      let next: LoopbackTarget | null = null;
      try {
        next = parseLoopbackHttpUrl(
          new URL(location, `http://localhost:${current.port}${current.path}`).href,
        );
      } catch {
        next = null;
      }
      // redirect off the loopback: hand the rest to the network
      if (!next) return null;
      if (status === 303 || ((status === 301 || status === 302) && currentMethod === "POST")) {
        currentMethod = "GET";
        currentBody = undefined;
        delete headers["content-length"];
        delete headers["content-type"];
      }
      delete headers.host;
      current = next;
      continue;
    }
    if (isRedirect && redirectMode === "error") {
      throw new TypeError("Failed to fetch: redirect not allowed");
    }

    // null-body statuses cannot carry a body in a Response
    const nullBody = status === 204 || status === 205 || status === 304 || currentMethod === "HEAD";
    const payload = result.body;
    const bodyInit =
      nullBody || !payload || payload.byteLength === 0
        ? null
        : (payload.buffer.slice(
            payload.byteOffset,
            payload.byteOffset + payload.byteLength,
          ) as ArrayBuffer);
    const response = new Response(bodyInit, {
      status,
      statusText: result.statusMessage || "",
      headers: responseHeaders,
    });
    try {
      Object.defineProperty(response, "url", {
        configurable: true,
        value: `http://localhost:${current.port}${current.path}`,
      });
    } catch {
      /* url stays "" */
    }
    return response;
  }
  throw new TypeError("Failed to fetch: too many redirects");
}

// ── Sync promise infrastructure ──
// SyncThenable and SyncPromise let __syncAwait unwrap values without hitting
// the microtask queue. This is how require() can work synchronously even when
// modules use async patterns internally.

// .then() fires synchronously when value is already resolved
class SyncThenable<T> {
  private _value: T;
  constructor(value: T) {
    this._value = value;
  }
  then<R>(
    onFulfilled?: ((v: T) => R) | null,
    _onRejected?: ((e: any) => R) | null,
  ): SyncThenable<R> | this {
    if (!onFulfilled) return this;
    const result = onFulfilled(this._value);
    // like a promise, adopt a thenable the callback returns (a CJS shim's
    // `import("./index.js").then((m) => m.fn())` hands back fn's promise)
    if (result && typeof (result as { then?: unknown }).then === "function") {
      return result as unknown as SyncThenable<R>;
    }
    return new SyncThenable(result);
  }
  catch(_onRejected?: ((e: any) => unknown) | null): this {
    return this;
  }
  finally(onFinally?: (() => void) | null): this {
    if (onFinally) onFinally();
    return this;
  }
}

// Try to synchronously unwrap a thenable. Returns the value if .then() fires sync,
// otherwise returns the original value (possibly a native Promise).
// The synchronous fast-path in SyncPromise.then below is gated on this scope:
// user-code .then calls outside of it keep native microtask timing (Node parity),
// while require() machinery unwrapping inside it keeps working synchronously.
// (The scope lives in helpers/sync-scope so polyfills can see it too.)
function syncAwait(val: unknown): unknown {
  // like `await`, a thenable resolved with another thenable is followed on
  // (bounded, against thenables that resolve to themselves)
  for (let hops = 0; hops < 32; hops++) {
    const next = syncAwaitOnce(val);
    if (next === val || !next || typeof (next as { then?: unknown }).then !== "function") return next;
    val = next;
  }
  return val;
}

function syncAwaitOnce(val: unknown): unknown {
  if (val && typeof (val as any).then === "function") {
    let resolved: unknown;
    let gotSync = false;
    let rejected = false;
    let error: unknown;
    // only a SyncPromise can report a rejection synchronously; a rejection
    // handler on a pending native promise would just swallow its error
    const onRejected =
      isSyncPromiseInstance(val)
        ? (e: unknown) => {
            error = e;
            rejected = true;
          }
        : undefined;
    const derived = inSyncScope(() =>
      (val as any).then((v: unknown) => {
        resolved = v;
        gotSync = true;
      }, onRejected),
    );
    // val itself goes back to the caller, who handles its rejection; the
    // promise this .then() made must not report it again as unhandled
    if (!onRejected && derived && typeof derived.then === "function") {
      derived.then(undefined, () => {});
    }
    if (gotSync) return resolved;
    // `await` of a rejected promise throws at the await site
    if (rejected) throw error;
  }
  return val;
}

/**
 * Thunk form emitted by the TLA transform: `await EXPR` compiles to
 * `__syncAwaitFn(() => (EXPR))`. The whole argument — including any
 * `.then` chains — evaluates inside the sync scope, so chained promises
 * unwrap synchronously exactly like values passed to `syncAwait`.
 * Genuinely async values behave as before (returned pending).
 */
function syncAwaitFn(thunk: () => unknown): unknown {
  return inSyncScope(() => syncAwait(thunk()));
}

/**
 * Body of an async function under the full de-async transform
 * (`__asyncBody(() => { BODY })`): it runs right away, its awaits unwrapped,
 * and the function returns a promise already settled with the outcome, so
 * callers can still .then()/.catch() it and an await of it unwraps at once.
 */
function asyncBody(body: () => unknown): Promise<unknown> {
  let value: unknown;
  try {
    value = inSyncScope(body);
  } catch (error) {
    return new SyncPromiseClass((_resolve, reject) => reject(error));
  }
  return new SyncPromiseClass((resolve) => resolve(value));
}
/**
 * Async function in a module with top-level await (the "scoped" transform):
 * called while a top-level await is being unwrapped it runs de-asynced, so
 * `await f()` settles on the spot; any other call stays natively async.
 */
asyncBody.pick = (deAsynced: () => unknown, native: () => Promise<unknown>): Promise<unknown> =>
  syncScopeDepth() > 0 ? asyncBody(deAsynced) : native();
// reaches module wrappers alongside syncAwaitFn (see buildModuleWrapper)
(syncAwaitFn as typeof syncAwaitFn & { asyncBody?: typeof asyncBody }).asyncBody = asyncBody;

// Promise subclass that resolves .then() synchronously when the executor resolves sync.
// Needed because async functions always return native Promises, but when their body
// resolves synchronously we want __syncAwait to unwrap the result.
// SyncPromise instances, tracked without touching properties of the value:
// a resolved value can be a Proxy that throws on unknown keys (Chai's
// assertion objects do), and Node itself reads only `.then`.
const syncPromiseInstances = new WeakSet<object>();
const isSyncPromiseInstance = (v: unknown): boolean =>
  typeof v === "object" && v !== null && syncPromiseInstances.has(v);

// Injected as `Promise` inside module wrappers.
function createSyncPromise(): typeof Promise {
  // async_hooks installs a context-propagating global Promise during module
  // initialization. async functions still return promises from the intrinsic
  // constructor, and napi-rs uses instanceof Promise to identify callback
  // results. keep that check anchored to the intrinsic constructor so native
  // async plugin hooks (rolldown/vite and other napi clients) are awaited
  // instead of being decoded as ordinary objects.
  const NativePromise = asyncCtxPolyfill.getNativePromiseConstructor();
  const noop = (): void => {};
  const markHandled = (p: Promise<unknown>): void => {
    NativePromise.prototype.then.call(p, undefined, noop);
  };
  const isSyncPromise = (v: unknown): v is SyncPromise<any> => isSyncPromiseInstance(v);

  class SyncPromise<T> extends NativePromise<T> {
    static { withName("Promise", this); }

    private _syncValue: T | undefined;
    private _syncResolved = false;
    private _syncRejected = false;
    private _syncError: any;

    // Set on promises whose value can be computed ahead of native timing:
    // .then() results created outside a sync scope, and promises adopting
    // one of those. syncAwait forces them so a chain built before a
    // top-level `await` still unwraps synchronously.
    private _lazy?: () => void;

    constructor(
      executor: (
        resolve: (value: T | PromiseLike<T>) => void,
        reject: (reason?: any) => void,
      ) => void,
    ) {
      let syncVal: T | undefined;
      let syncResolved = false;
      let syncRejected = false;
      let syncErr: any;
      let adopted: SyncPromise<T> | undefined;

      super((resolve, reject) => {
        executor(
          (value) => {
            // Adopting a SyncPromise outside a sync scope: keep native
            // adoption timing, but remember the source so it can be forced.
            if (syncScopeDepth() === 0 && isSyncPromise(value)) {
              adopted = value;
              resolve(value);
              return;
            }
            // Try sync unwrap. If it can't resolve sync, let native handle it.
            // Without this, p-limit's resolve(asyncPromise) gets treated as
            // sync-resolved with the Promise object as the value.
            if (
              value &&
              typeof value === "object" &&
              typeof (value as any).then === "function"
            ) {
              let innerResolved = false;
              let innerVal: T | undefined;
              let innerRejected = false;
              let innerErr: any;
              (value as any).then(
                (v: T) => {
                  innerVal = v;
                  innerResolved = true;
                },
                (e: any) => {
                  innerErr = e;
                  innerRejected = true;
                },
              );
              if (innerResolved) {
                syncVal = innerVal;
                syncResolved = true;
                resolve(innerVal!);
                return;
              }
              if (innerRejected) {
                syncRejected = true;
                syncErr = innerErr;
                reject(innerErr);
                return;
              }
              resolve(value);
              return;
            }
            syncVal = value as T;
            syncResolved = true;
            resolve(value);
          },
          (reason) => {
            syncRejected = true;
            syncErr = reason;
            reject(reason);
          },
        );
      });
      syncPromiseInstances.add(this);

      this._syncValue = syncVal;
      this._syncResolved = syncResolved;
      this._syncRejected = syncRejected;
      this._syncError = syncErr;

      // No blanket rejection suppression here: an unhandled rejection has to
      // reach the host's unhandledrejection event (node exits 1 on it).
      // Rejections consumed on a sync path are marked handled there instead.
      if (adopted) {
        const src = adopted;
        this._lazy = () => {
          src._force();
          if (src._syncResolved) {
            this._syncResolved = true;
            this._syncValue = src._syncValue;
          } else if (src._syncRejected) {
            this._syncRejected = true;
            this._syncError = src._syncError;
          }
        };
      }
    }

    _force(): void {
      const lazy = this._lazy;
      if (lazy && !this._syncResolved && !this._syncRejected) {
        lazy();
        // settled: drop the link so a long chain doesn't keep its parents alive
        if (this._syncResolved || this._syncRejected) this._lazy = undefined;
      }
    }

    // .then() outside a sync scope on a promise whose value is (or can be)
    // known synchronously. The reaction is a real native one, so timing
    // matches node; _lazy lets syncAwait compute the same result early.
    // Either way the callback runs at most once.
    private _lazyThen(
      onFulfilled?: ((value: T) => any) | null,
      onRejected?: ((reason: any) => any) | null,
    ): Promise<any> {
      let state = 0; // 0 pending, 1 fulfilled, 2 rejected
      let out: any;
      const settle = (ok: boolean, v: any): void => {
        if (state !== 0) return;
        try {
          if (ok) out = onFulfilled ? onFulfilled(v) : v;
          else if (onRejected) out = onRejected(v);
          else {
            state = 2;
            out = v;
            return;
          }
          state = 1;
        } catch (e) {
          state = 2;
          out = e;
        }
      };
      // runs as the native reaction: the result is final now, so record it
      // and drop the lazy link (which holds the parent) — a queue built as
      // `q = q.then(task)` must not keep every earlier step reachable
      const result = (): any => {
        derived._lazy = undefined;
        if (state === 2) {
          derived._syncRejected = true;
          derived._syncError = out;
          throw out;
        }
        if (!(out && typeof out.then === "function")) {
          derived._syncResolved = true;
          derived._syncValue = out;
        }
        return out;
      };
      const derived: SyncPromise<any> = super.then(
        (v) => {
          settle(true, v);
          return result();
        },
        (e) => {
          settle(false, e);
          return result();
        },
      ) as SyncPromise<any>;
      const parent = this;
      derived._lazy = () => {
        parent._force();
        if (parent._syncResolved) settle(true, parent._syncValue);
        else if (parent._syncRejected) settle(false, parent._syncError);
        else return;
        if (state === 2) {
          derived._syncRejected = true;
          derived._syncError = out;
          return;
        }
        if (out && typeof out.then === "function") {
          let ok = false;
          let bad = false;
          let v: any;
          out.then(
            (x: any) => {
              ok = true;
              v = x;
            },
            (e: any) => {
              bad = true;
              v = e;
            },
          );
          if (ok) {
            derived._syncResolved = true;
            derived._syncValue = v;
          } else if (bad) {
            derived._syncRejected = true;
            derived._syncError = v;
          }
          return;
        }
        derived._syncResolved = true;
        derived._syncValue = out;
      };
      return derived;
    }

    then<TResult1 = T, TResult2 = never>(
      onFulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
      onRejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      // Native reactions are guarded at their intrinsic prototype. Only the
      // synchronous unwrap path bypasses that boundary and needs its own guard.
      if (syncScopeDepth() > 0) {
        if (typeof onFulfilled === "function") onFulfilled = guardExitCallback(onFulfilled) as typeof onFulfilled;
        onRejected = guardExitRejection(onRejected) as typeof onRejected;
      }
      // Sync fast-path ONLY inside an explicit sync scope (syncAwait above):
      // it exists so require() machinery can unwrap synchronously. Everywhere
      // else, fall through to native microtask timing so user-visible .then
      // ordering matches Node (sync statements, then nextTick, then promises).
      if (syncScopeDepth() > 0) this._force();
      if (syncScopeDepth() > 0 && this._syncResolved && onFulfilled) {
        try {
          const result = onFulfilled(this._syncValue as T);
          if (
            result &&
            typeof result === "object" &&
            typeof (result as any).then === "function"
          ) {
            let innerVal: any;
            let innerResolved = false;
            let innerRejected = false;
            let innerErr: any;
            (result as any).then(
              (v: any) => {
                innerVal = v;
                innerResolved = true;
              },
              (e: any) => {
                innerErr = e;
                innerRejected = true;
              },
            );
            if (innerResolved) {
              return new SyncPromise<TResult1>((res) => res(innerVal)) as any;
            }
            if (innerRejected) {
              if (onRejected) {
                return new SyncPromise<TResult2>((res) =>
                  res(onRejected(innerErr) as TResult2),
                ) as any;
              }
              return new SyncPromise<TResult2>((_, rej) =>
                rej(innerErr),
              ) as any;
            }
            return NativePromise.resolve(result).then(null, onRejected) as any;
          }
          return new SyncPromise<TResult1>((res) =>
            res(result as TResult1),
          ) as any;
        } catch (e) {
          if (onRejected) {
            return new SyncPromise<TResult2>((res) =>
              res(onRejected(e) as TResult2),
            ) as any;
          }
          // Must be SyncPromise so downstream .catch() fires sync (p-locate depends on this)
          return new SyncPromise<TResult2>((_, rej) => rej(e)) as any;
        }
      }
      if (this._syncRejected && syncScopeDepth() > 0) {
        // consumed synchronously: the native promise must not also report
        // an unhandled rejection
        markHandled(this);
        if (!onRejected) {
          return new SyncPromise<TResult2>((_, rej) =>
            rej(this._syncError),
          ) as any;
        }
        try {
          const result = onRejected(this._syncError);
          return new SyncPromise<TResult2>((res) =>
            res(result as TResult2),
          ) as any;
        } catch (e) {
          return new SyncPromise<TResult2>((_, rej) => rej(e)) as any;
        }
      }
      if (this._lazy || this._syncResolved || this._syncRejected) {
        return this._lazyThen(onFulfilled, onRejected);
      }
      return super.then(onFulfilled, onRejected);
    }
  }

  // instanceof must work for native Promises too since we inject SyncPromise as `Promise`
  Object.defineProperty(SyncPromise, Symbol.hasInstance, {
    value: (instance: any) => instance instanceof NativePromise,
    configurable: true,
  });

  (SyncPromise as any).resolve = (value: any) => {
    if (
      value &&
      typeof value === "object" &&
      typeof (value as any).then === "function"
    ) {
      return new SyncPromise((res) => res(value));
    }
    return new SyncPromise((res) => res(value));
  };
  (SyncPromise as any).reject = (reason: any) =>
    new SyncPromise((_, rej) => rej(reason));

  // Inside a sync scope, lazy .then() results are forced so a combinator over
  // promises built earlier can still settle synchronously.
  const collect = (iterable: Iterable<any>): any[] => {
    const arr = Array.from(iterable);
    if (syncScopeDepth() > 0) {
      for (const v of arr) if (isSyncPromise(v)) v._force();
    }
    return arr;
  };
  // A sync result stands in for the native combinator, which would have
  // attached a handler to every input: do the same so a rejected input
  // doesn't also surface as an unhandled rejection.
  const consumed = (arr: any[]): void => {
    for (const v of arr) if (v instanceof NativePromise) markHandled(v);
  };

  // all/race/allSettled/any return SyncPromise so __syncAwait can unwrap them
  (SyncPromise as any).all = (iterable: Iterable<any>) => {
    const arr = collect(iterable);
    const results: any[] = new Array(arr.length);
    let allSync = true;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v instanceof SyncPromise) {
        if ((v as any)._syncResolved) {
          results[i] = (v as any)._syncValue;
        } else if ((v as any)._syncRejected) {
          consumed(arr);
          return new SyncPromise((_, rej) => rej((v as any)._syncError));
        } else {
          allSync = false;
          break;
        }
      } else if (v && typeof v === "object" && typeof v.then === "function") {
        let probed = false,
          pVal: any;
        v.then((x: any) => {
          pVal = x;
          probed = true;
        });
        if (probed) {
          results[i] = pVal;
        } else {
          allSync = false;
          break;
        }
      } else {
        results[i] = v;
      }
    }
    if (allSync) {
      return new SyncPromise((res: any) => res(results));
    }
    return new SyncPromise((res: any, rej: any) => {
      NativePromise.all(arr).then(res, rej);
    });
  };

  (SyncPromise as any).allSettled = (iterable: Iterable<any>) => {
    const arr = collect(iterable);
    const results: any[] = new Array(arr.length);
    let allSync = true;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v instanceof SyncPromise) {
        if ((v as any)._syncResolved) {
          results[i] = { status: "fulfilled", value: (v as any)._syncValue };
        } else if ((v as any)._syncRejected) {
          results[i] = { status: "rejected", reason: (v as any)._syncError };
        } else {
          allSync = false;
          break;
        }
      } else if (v && typeof v === "object" && typeof v.then === "function") {
        allSync = false;
        break;
      } else {
        results[i] = { status: "fulfilled", value: v };
      }
    }
    if (allSync) {
      consumed(arr);
      return new SyncPromise((res: any) => res(results));
    }
    return new SyncPromise((res: any, rej: any) => {
      NativePromise.allSettled(arr).then(res, rej);
    });
  };

  (SyncPromise as any).race = (iterable: Iterable<any>) => {
    const arr = collect(iterable);
    for (const v of arr) {
      if (v instanceof SyncPromise) {
        if ((v as any)._syncResolved) {
          consumed(arr);
          return new SyncPromise((res: any) => res((v as any)._syncValue));
        }
        if ((v as any)._syncRejected) {
          consumed(arr);
          return new SyncPromise((_, rej: any) => rej((v as any)._syncError));
        }
      } else if (
        !(v && typeof v === "object" && typeof v.then === "function")
      ) {
        consumed(arr);
        return new SyncPromise((res: any) => res(v));
      }
    }
    return new SyncPromise((res: any, rej: any) => {
      NativePromise.race(arr).then(res, rej);
    });
  };

  (SyncPromise as any).any = (iterable: Iterable<any>) => {
    const arr = collect(iterable);
    for (const v of arr) {
      if (v instanceof SyncPromise && (v as any)._syncResolved) {
        consumed(arr);
        return new SyncPromise((res: any) => res((v as any)._syncValue));
      }
      if (!(v && typeof v === "object" && typeof v.then === "function")) {
        consumed(arr);
        return new SyncPromise((res: any) => res(v));
      }
    }
    let allSyncRejected = true;
    const errors: any[] = [];
    for (const v of arr) {
      if (v instanceof SyncPromise && (v as any)._syncRejected) {
        errors.push((v as any)._syncError);
      } else {
        allSyncRejected = false;
        break;
      }
    }
    if (allSyncRejected && arr.length > 0) {
      consumed(arr);
      return new SyncPromise((_, rej: any) =>
        rej(new AggregateError(errors, "All promises were rejected")),
      );
    }
    return new SyncPromise((res: any, rej: any) => {
      NativePromise.any(arr).then(res, rej);
    });
  };

  return SyncPromise as any;
}

const SyncPromiseClass = createSyncPromise();
setSyncPromiseClass(SyncPromiseClass);

function toImportNamespace(loaded: unknown): Record<string, unknown> {
  if (loaded == null || (typeof loaded !== "object" && typeof loaded !== "function")) {
    return { default: loaded };
  }

  const mod = loaded as Record<string, unknown>;
  if (isModuleNamespace(mod)) return mod;

  const ns: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(mod)) ns[key] = mod[key];

  // native import() exposes CommonJS module.exports as default. without this,
  // dynamic imports of callable CJS modules become a namespace of the function's
  // own properties (length, name, ...), so vite's react plugin passes that
  // namespace to babel as a plugin object.
  if ((mod as any).__esModule !== true || !("default" in mod)) {
    ns.default = loaded;
    return ns;
  }

  // import() should yield a module namespace like Node. Hoist named exports
  // off default when the CJS interop layer only put them there.
  const def = mod.default;
  if (def && (typeof def === "object" || typeof def === "function")) {
    for (const key of Object.getOwnPropertyNames(def)) {
      if (key === "default") continue;
      if (ns[key] === undefined) ns[key] = (def as Record<string, unknown>)[key];
    }
    if (ns.default === undefined) ns.default = def;
  }

  return ns;
}

type DynamicLoader = ((specifier: unknown) => SyncThenable<unknown> | Promise<unknown>) & {
  /** Module-scoped `Function` whose bodies route import() through this loader. */
  Function: FunctionConstructor;
};

function makeDynamicLoader(resolver: ResolverFn): DynamicLoader {
  const load = (specifier: unknown): SyncThenable<unknown> | Promise<unknown> => {
    let id: string;
    try {
      // import() uses ToString, unlike require(), which requires a string.
      // Template coercion also rejects Symbols as the native operator does.
      id = `${specifier}`;
    } catch (err) {
      return new SyncPromiseClass((_resolve, reject) => reject(err));
    }
    try {
      return loadNow(id);
    } catch (err) {
      if (!(err instanceof AsyncModuleInitializationRequired)) throw err;

      // Dynamic imports can happen from async callbacks after the entry module
      // has already returned. Await and retry at this boundary so those late
      // imports cannot receive an uninitialized synchronous polyfill.
      return err.ready.then(() => loadNow(id));
    }
  };
  const loadNow = (specifier: string): SyncThenable<unknown> | Promise<unknown> => {
    // inside a synchronous unwrap (a module de-asynced for top-level await)
    // the import has to settle on the spot, so it loads the synchronous way
    if (resolver.importDynamic && syncScopeDepth() === 0) {
      const { record, exports, pending } = resolver.importDynamic(specifier);
      if (pending) return pending.then(() => toImportNamespace(importedFrom(record!)));
      return new SyncThenable(toImportNamespace(exports));
    }
    const exports = resolver.importSync ? resolver.importSync(specifier) : resolver(specifier);
    return new SyncThenable(toImportNamespace(exports));
  };
  return Object.assign(load, { Function: makeScopedFunction(load) });
}

const NativeFunction = Function;

// `new Function("m", "return import(m)")` is how CommonJS builds keep an
// ESM-only dependency loadable (@preact/preset-vite, import-meta-resolve,
// ...): the body is assembled at runtime, so the AST rewrite of import() ->
// __asyncLoad() never sees it and the worker's native import() receives a
// bare specifier it cannot resolve ("Failed to resolve module specifier").
// Each module gets a Function whose bodies get the same rewrite, with
// __asyncLoad bound to that module's resolver. Bodies without import() go
// to the native constructor untouched.
function makeScopedFunction(asyncLoad: (specifier: string) => unknown): FunctionConstructor {
  const Scoped = function Function(this: unknown, ...args: unknown[]): unknown {
    const body = args.length ? String(args[args.length - 1]) : "";
    if (!/\bimport\s*\(/.test(body)) return NativeFunction(...(args as string[]));
    const params = args.slice(0, -1).map(String);
    const inner = NativeFunction("__asyncLoad", ...params, rewriteDynamicImportsRegex(body));
    const wrapped = function (this: unknown, ...callArgs: unknown[]) {
      return inner.call(this, asyncLoad, ...callArgs);
    };
    Object.defineProperty(wrapped, "length", { value: Math.max(0, inner.length - 1) });
    Object.defineProperty(wrapped, "toString", { value: () => inner.toString() });
    return wrapped;
  };
  Scoped.prototype = NativeFunction.prototype;
  return Scoped as unknown as FunctionConstructor;
}

// ── Types ──
export interface RunFileOptions {
  /** Directory relative specifiers resolve from (default: dirname(filename)). */
  resolveDir?: string;
  /** What stack traces call the file (default: filename). */
  sourceName?: string;
}

export interface ModuleRecord {
  id: string;
  filename: string;
  exports: unknown;
  loaded: boolean;
  children: ModuleRecord[];
  paths: string[];
  parent: ModuleRecord | null;
}

export interface EngineOptions {
  cwd?: string;
  env?: Record<string, string>;
  onConsole?: (method: string, args: unknown[]) => void;
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  workerThreadsOverride?: {
    isMainThread: boolean;
    parentPort: unknown;
    workerData: unknown;
    threadId: number;
  };
  handler?: import("./memory-handler.js").MemoryHandler;
  enableSharedArrayBuffer?: boolean;
  /** Injected transform cache (e.g. the shared worker LRU). Takes precedence
   *  over `handler`'s cache. Must behave like Map<string, string>. */
  transformCache?: Map<string, string>;
}

export interface ResolverFn {
  (id: string): unknown;
  resolve: (id: string, options?: { paths?: string[] }) => string;
  cache: Record<string, ModuleRecord>;
  extensions: Record<string, unknown>;
  main: ModuleRecord | null;
  _ownerRecord?: ModuleRecord;
  /**
   * Loads a module's static imports. Returns a promise when one of them
   * evaluates asynchronously (top-level await), which the module's body must
   * wait for; null otherwise.
   */
  preloadImports: (specifiers: string[]) => Promise<void> | null;
  /**
   * A static import from a module whose body can wait: throws ImportPending
   * for a module still evaluating. Synchronous loaders keep import export
   * conditions while evaluating the module without an asynchronous wait.
   */
  esm?: (id: string) => unknown;
  /** Import conditions with synchronous evaluation (de-asynced modules). */
  importSync?: (id: string) => unknown;
  /**
   * import(): loads `id` like a static import, so top-level await in its
   * graph runs natively. `pending` is set while it is still evaluating.
   * Absent where imports can't wait (modules de-asynced for top-level await).
   */
  importDynamic?: (id: string) => { record: ModuleRecord | null; exports: unknown; pending: Promise<void> | null };
}

/** Build the Node-compatible import.meta object for a module under `resolver`. */
function importMetaForModule(
  resolver: ResolverFn,
  filename: string,
  dirname: string,
) {
  return createImportMeta({
    filename,
    dirname,
    isMain: resolver.main != null && resolver.main.filename === filename,
    isBuiltin: moduleSysPolyfill.isBuiltin,
    resolvePath: (specifier, fromDir) =>
      resolver.resolve(specifier, { paths: [fromDir] }),
  });
}

// Mutable copy so packages can monkey-patch frozen polyfill namespaces
function shallowCopy(source: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const k of Object.keys(source)) copy[k] = source[k];
  return copy;
}

// Packages that keep resolving require-first even for import. Nodepod turns an
// ES module's named imports into one-time reads, so a binding the exporter
// assigns after the import ran (`export let locator;` in svelte's compiler
// state, set later by reset()) stays undefined in its importers. These
// packages ship a bundled build behind the `require` condition that has no
// such cross-module bindings, and loading their ES module source instead made
// every SvelteKit template fail with "locator is not a function". Drop an
// entry once named imports are live bindings.
const REQUIRE_FIRST_PACKAGES: ReadonlySet<string> = new Set(["svelte"]);

// ── Core module registry ──
const CORE_MODULES: Record<string, unknown> = {
  path: pathPolyfill,
  http: shallowCopy(httpPolyfill as unknown as Record<string, unknown>),
  https: shallowCopy(httpsPolyfill as unknown as Record<string, unknown>),
  net: tcpPolyfill,
  events: eventBusPolyfill,
  stream: streamPolyfill,
  buffer: bufferPolyfill,
  url: urlPolyfill,
  querystring: qsPolyfill,
  util: helpersPolyfill,
  tty: ttyPolyfill,
  os: osPolyfill,
  crypto: shallowCopy(hashingPolyfill as unknown as Record<string, unknown>),
  zlib: compressionPolyfill,
  dns: dnsPolyfill,
  child_process: shellExecProxy,
  "child_process/promises": new Proxy({} as any, {
    get(_t, prop) {
      if (!_shellExecPolyfill?.promises) return undefined;
      return _shellExecPolyfill.promises[prop];
    },
    ownKeys() {
      if (!_shellExecPolyfill?.promises) return [];
      return Reflect.ownKeys(_shellExecPolyfill.promises);
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (!_shellExecPolyfill?.promises) return undefined;
      return forwardedDescriptor(_shellExecPolyfill.promises, prop);
    },
    has(_t, prop) {
      if (!_shellExecPolyfill?.promises) return false;
      return prop in _shellExecPolyfill.promises;
    },
  }),
  assert: assertPolyfill,
  string_decoder: stringDecoderPolyfill,
  timers: timersPolyfill,
  constants: constantsPolyfill,
  punycode: punycodePolyfill,
  _http_agent: { Agent: httpPolyfill.Agent, globalAgent: httpPolyfill.globalAgent },
  _http_client: { ClientRequest: httpPolyfill.ClientRequest },
  _http_common: {
    _checkIsHttpToken: outgoingPolyfill._checkIsHttpToken,
    _checkInvalidHeaderChar: outgoingPolyfill._checkInvalidHeaderChar,
    methods: httpPolyfill.METHODS,
  },
  _http_incoming: { IncomingMessage: httpPolyfill.IncomingMessage },
  _http_outgoing: {
    OutgoingMessage: outgoingPolyfill.OutgoingMessage,
    validateHeaderName: outgoingPolyfill.validateHeaderName,
    validateHeaderValue: outgoingPolyfill.validateHeaderValue,
  },
  _http_server: {
    STATUS_CODES: httpPolyfill.STATUS_CODES,
    Server: httpPolyfill.Server,
    ServerResponse: httpPolyfill.ServerResponse,
  },
  chokidar: watcherPolyfill,
  ws: wsPolyfill,
  fsevents: macEventsPolyfill,
  readdirp: scannerPolyfill,
  module: moduleSysPolyfill.Module,
  perf_hooks: perfPolyfill,
  worker_threads: threadPoolPolyfill,
  esbuild: esbuildPolyfill,
  rollup: rollupPolyfill,
  v8: v8Polyfill,
  readline: lineReaderPolyfill,
  tls: tlsPolyfill,
  http2: http2Polyfill,
  cluster: clusterPolyfill,
  dgram: udpPolyfill,
  vm: vmPolyfill,
  inspector: debugPolyfill,
  "inspector/promises": debugPolyfill,
  async_hooks: asyncCtxPolyfill,
  domain: domainPolyfill,
  diagnostics_channel: tracePolyfill,
  console: { ...console, Console: consolePolyfill.Console },
  repl: replPolyfill,
  test: testPolyfill.default,
  trace_events: traceEventsPolyfill,
  wasi: wasiPolyfill,
  sea: seaPolyfill,
  sqlite: sqlitePolyfill,
  quic: quicPolyfill,
  // native packages (lightningcss, tailwindcss/oxide, rolldown, @node-rs/*) load via generic WASM fallback, no hardcoded polyfills
  sys: helpersPolyfill,
  "util/types": helpersPolyfill.types,
  "path/posix": pathPolyfill,
  "path/win32": pathPolyfill.win32,
  "timers/promises": timersPromises,
  "stream/promises": streamPromises,
  "zlib/promises": compressionPolyfill.promises,
  "stream/web": {
    ReadableStream: globalThis.ReadableStream,
    WritableStream: globalThis.WritableStream,
    TransformStream: globalThis.TransformStream,
    ByteLengthQueuingStrategy: globalThis.ByteLengthQueuingStrategy,
    CountQueuingStrategy: globalThis.CountQueuingStrategy,
  },
  "stream/consumers": {
    async arrayBuffer(stream: any): Promise<ArrayBuffer> {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(
          typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
        );
      }
      let len = 0;
      for (const c of chunks) len += c.byteLength;
      const buf = new Uint8Array(len);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      return buf.buffer;
    },
    async blob(stream: any): Promise<Blob> {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(
          typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
        );
      }
      return new Blob(chunks as unknown as BlobPart[]);
    },
    async buffer(stream: any): Promise<Uint8Array> {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(
          typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
        );
      }
      let len = 0;
      for (const c of chunks) len += c.byteLength;
      const buf = new Uint8Array(len);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      return buf;
    },
    async json(stream: any): Promise<unknown> {
      const chunks: string[] = [];
      for await (const chunk of stream) {
        chunks.push(
          typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
        );
      }
      return JSON.parse(chunks.join(""));
    },
    async text(stream: any): Promise<string> {
      const chunks: string[] = [];
      for await (const chunk of stream) {
        chunks.push(
          typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
        );
      }
      return chunks.join("");
    },
  },
  "dns/promises": dnsPromises,
  // the strict variant: equal() is ===, deepEqual() is deepStrictEqual()
  "assert/strict": (assertPolyfill as any).strict,
  "readline/promises": readlinePromises,
  _stream_readable: Readable,
  _stream_writable: Writable,
  _stream_duplex: Duplex,
  _stream_transform: Transform,
  _stream_passthrough: PassThrough,
  // Vite imports rollup/parseAst which normally uses native bindings
  "rollup/parseAst": {
    parseAst: rollupPolyfill.parseAst,
    parseAstAsync: rollupPolyfill.parseAstAsync,
  },
  // Vite 8+ imports rolldown/parseAst → oxc wrap(binding.parse()). The WASM
  // binding's parse can return undefined, so wrap crashes on `.errors`. Serve
  // the same acorn Program AST rollup/parseAst already provides.
  "rolldown/parseAst": {
    parseAst: rollupPolyfill.parseAst,
    parseAstAsync: rollupPolyfill.parseAstAsync,
  },
};

for (const exports of Object.values(CORE_MODULES)) nameClasses(exports as object);

// last-resort CDN polyfills used only when a native package fails to load and no WASM npm alt works
// installed WASM packages always win, loaded on-demand
const NATIVE_PACKAGE_POLYFILLS: Record<string, unknown> = {
  // lightningcss-wasm is tried first but its 15.9MB .wasm often fails to extract, so we fall back to loading from CDN
  lightningcss: lightningcssPolyfill,
};

class AsyncModuleInitializationRequired extends Error {
  constructor(
    readonly moduleId: string,
    readonly ready: Promise<unknown>,
  ) {
    super(`Asynchronous initialization is required before loading '${moduleId}'`);
    this.name = "AsyncModuleInitializationRequired";
  }
}

// ── Console wrapper ──
// Captured at module load time to avoid infinite recursion when globalThis.console is overridden
const _nativeConsole = console;

const _consoles = new WeakMap<ProcessObject, Console>();

/** The console of a process, one for all its modules as in Node. */
function consoleOf(proc: ProcessObject, onConsole: EngineOptions["onConsole"]): Console {
  let shared = _consoles.get(proc);
  if (!shared) {
    shared = (
      onConsole
        ? consolePolyfill.createConsole(onConsole, proc)
        : { ..._nativeConsole, Console: consolePolyfill.Console }
    ) as Console;
    _consoles.set(proc, shared);
  }
  return shared;
}

// ── Module resolver & loader ──
// each engine's own fs.readFileSync, to tell when user code has replaced it
const ownReadFileSync = new WeakMap<FsBridge, FsBridge["readFileSync"]>();

function buildResolver(
  vol: MemoryVolume,
  fsBridge: FsBridge,
  proc: ProcessObject,
  baseDir: string,
  cache: Record<string, ModuleRecord>,
  opts: EngineOptions,
  codeCache?: Map<string, string>,
  deAsyncImports = false,
  // static imports can wait for a module evaluating asynchronously (see esm)
  asyncImports = false,
): ResolverFn {
  // Shared across all resolvers — avoids re-resolving the same paths/manifests per module
  // Use bounded LRU when a memory handler is available, else plain Map
  const resolveCache: Map<string, string | null> =
    (cache as any).__resolveCache ??
    ((cache as any).__resolveCache = opts.handler
      ? new _LRUCache<string, string | null>(
          opts.handler.options.resolveCacheSize,
        )
      : new Map());
  const manifestCache: Map<string, PackageManifest | null> =
    (cache as any).__manifestCache ??
    ((cache as any).__manifestCache = opts.handler
      ? new _LRUCache<string, PackageManifest | null>(
          opts.handler.options.manifestCacheSize,
        )
      : new Map());
  // Shared across all resolvers — deduplicates same-version packages from nested node_modules
  const _pkgIdentityMap: Record<string, string> =
    (cache as any).__pkgIdentityMap ?? ((cache as any).__pkgIdentityMap = {});
  // package dir -> name@version of each dependency / peer it resolves
  const _pkgDepViews: Map<string, string> =
    (cache as any).__pkgDepViews ?? ((cache as any).__pkgDepViews = new Map());

  // paths without a (readable) package.json, apart from the parsed manifests:
  // resolution probes far more directories without one than packages exist,
  // and in one LRU the misses kept evicting (and re-parsing) real manifests
  const missingManifests: Map<string, null> =
    (cache as any).__missingManifestCache ??
    ((cache as any).__missingManifestCache = opts.handler
      ? new _LRUCache<string, null>(opts.handler.options.resolveCacheSize)
      : new Map());

  const readManifest = (manifestPath: string): PackageManifest | null => {
    const cachedManifest = manifestCache.get(manifestPath);
    if (cachedManifest) return cachedManifest;
    if (missingManifests.has(manifestPath)) return null;
    // most lookups probe directories without a package.json; skip the ENOENT
    if (!vol.existsSync(manifestPath)) {
      missingManifests.set(manifestPath, null);
      return null;
    }
    try {
      const raw = vol.readFileSync(manifestPath, "utf8");
      const parsed = JSON.parse(raw) as PackageManifest;
      manifestCache.set(manifestPath, parsed);
      return parsed;
    } catch {
      missingManifests.set(manifestPath, null);
      return null;
    }
  };

  // Node reads module source through fs.readFileSync, and tools patch it to
  // rewrite what require() evaluates (vue-tsc's runTsc adds .vue support to
  // typescript/lib/tsc.js that way): use a replaced one, else the volume
  const readModuleSource = (p: string): string => {
    if (fsBridge.readFileSync === ownReadFileSync.get(fsBridge)) {
      return vol.readFileSync(p, "utf8");
    }
    return String(fsBridge.readFileSync(p, "utf8"));
  };

  // Which versions a package's dependencies and peers resolve to from its
  // directory. Two installed copies of one name@version are only the same
  // module when they also see the same dependencies: @napi-rs/wasm-runtime
  // nested under rolldown's wasm binding peers on @emnapi/core 2.x, the copy
  // nested under satteri's on 1.x, and sharing one instance hands satteri's
  // wasm the wrong emnapi imports. Only computed when two copies meet.
  const depViewOf = (pkgDir: string, manifest: PackageManifest): string => {
    let view = _pkgDepViews.get(pkgDir);
    if (view !== undefined) return view;
    const names = new Set([
      ...Object.keys(manifest.dependencies || {}),
      ...Object.keys(manifest.peerDependencies || {}),
      ...Object.keys(manifest.optionalDependencies || {}),
    ]);
    const parts: string[] = [];
    for (const name of names) {
      let version = "";
      for (let dir = pkgDir; ; dir = pathPolyfill.dirname(dir)) {
        if (!dir.endsWith("/node_modules")) {
          const dep = readManifest(
            (dir === "/" ? "" : dir) + "/node_modules/" + name + "/package.json",
          );
          if (dep) {
            version = dep.version || "0.0.0";
            break;
          }
        }
        if (dir === "/" || dir === "" || dir === ".") break;
      }
      parts.push(name + "@" + version);
    }
    view = parts.join(",");
    _pkgDepViews.set(pkgDir, view);
    return view;
  };

  // statSync(p).isFile() / isDirectory() without building a stat object
  const kindOf = (p: string): "file" | "directory" | null => {
    if (typeof vol.kindSync === "function") return vol.kindSync(p);
    if (!vol.existsSync(p)) return null;
    return vol.statSync(p).isFile() ? "file" : "directory";
  };

  // dir -> whether the nearest package.json declares "type": "module"
  const typeModuleCache: Map<string, boolean> =
    (cache as any).__typeModuleCache ??
    ((cache as any).__typeModuleCache = new Map());
  const isTypeModuleDir = (dir: string): boolean => {
    const cached = typeModuleCache.get(dir);
    if (cached !== undefined) return cached;
    const mf = readManifest(dir === "/" ? "/package.json" : dir + "/package.json");
    let result: boolean;
    if (mf) result = mf.type === "module";
    else if (dir === "/" || dir === "") result = false;
    else result = isTypeModuleDir(pathPolyfill.dirname(dir));
    typeModuleCache.set(dir, result);
    return result;
  };

  const resolveId = (
    id: string,
    fromDir: string,
    preferEsm: boolean = false,
  ): string => {
    if (typeof id !== "string") {
      throw new TypeError(
        `The "id" argument must be of type string. Received ${typeof id}`,
      );
    }
    if (id.startsWith("node:")) id = id.slice(5);

    if (/^file:/i.test(id)) {
      // path.join can collapse file:/// to file:/. Both are valid file URLs.
      // Parse before decoding so encoded '?' and '#' remain filename bytes.
      id = urlPolyfill.fileURLToPath(id);
      if (/^\/?[A-Za-z]:[\\/]/.test(id)) {
        id = "/" + id.replace(/^\/?[A-Za-z]:[\\/]/, "").replace(/\\/g, "/");
      }
    } else {
      const qIdx = id.indexOf("?");
      if (qIdx !== -1) id = id.slice(0, qIdx);
      const hashIdx = id.indexOf("#");
      if (hashIdx !== -1 && !id.startsWith("#")) id = id.slice(0, hashIdx);
    }

    if (id.includes("\\")) id = id.replace(/\\/g, "/");

    // Only actual Node builtins resolve to their symbolic module id. Other
    // entries in CORE_MODULES are runtime load shims for packages such as
    // rollup and esbuild; require.resolve() must still return their VFS path
    // so callers can derive package metadata from it.
    if (moduleSysPolyfill.isBuiltin(id)) {
      return id;
    }

    // Native Rust bindings can't run in browser — provide JS stubs
    if (id.startsWith("@rollup/rollup-")) {
      if (!CORE_MODULES[id]) {
        CORE_MODULES[id] = {
          parse: rollupPolyfill.parseAst,
          parseAsync: rollupPolyfill.parseAstAsync,
        };
      }
      return id;
    }

    if (id.startsWith("@rolldown/binding-") && !id.includes("wasm32-wasi")) {
      // platform-specific native binding (e.g. @rolldown/binding-linux-x64-gnu) — redirect to the wasm32-wasi variant via the generic napi-rs fallback below
      const e = new Error(
        `Cannot load native addon '${id}' — install @rolldown/binding-wasm32-wasi`,
      ) as Error & { code: string };
      e.code = "MODULE_NOT_FOUND";
      throw e;
    }

    if (id.startsWith("#")) {
      let dir = fromDir;
      while (dir !== "/" && dir) {
        const mf = readManifest(pathPolyfill.join(dir, "package.json"));
        if (mf?.imports) {
          for (const conds of [
            { browser: true, require: true },
            { require: true },
            { browser: true, import: true },
            {},
          ] as const) {
            try {
              const resolved = resolveImports(mf, id, conds);
              if (resolved?.length) {
                const full = pathPolyfill.join(dir, resolved[0]);
                if (vol.existsSync(full)) return full;
                for (const ext of IMPORTS_FIELD_EXTENSIONS) {
                  if (vol.existsSync(full + ext)) return full + ext;
                }
              }
            } catch {
              /* try next condition set */
            }
          }
        }
        const parent = pathPolyfill.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      // Unresolvable # imports get a stub (many are just feature-detection flags)
      const stubPath = `/node_modules/.nodepod-stubs/${id.slice(1)}.js`;
      if (!vol.existsSync(stubPath)) {
        vol.mkdirSync(pathPolyfill.dirname(stubPath), { recursive: true });
        vol.writeFileSync(stubPath, "module.exports = {};");
      }
      return stubPath;
    }

    // Conditional exports may point import and require at different files.
    // Share paths across module resolvers, but never across loading modes.
    const cacheKey = `${fromDir}|${id}|${preferEsm ? "import" : "require"}`;
    const cached = resolveCache.get(cacheKey);
    if (cached !== undefined) {
      if (cached === null) {
        const e = new Error(`Cannot find module '${id}'`) as Error & {
          code: string;
        };
        e.code = "MODULE_NOT_FOUND";
        throw e;
      }
      return cached;
    }

    const tryFile = (base: string): string | null => {
      const kind = kindOf(base);
      if (kind !== null) {
        if (kind === "file") return base;
        const localMf = readManifest(pathPolyfill.join(base, "package.json"));
        if (localMf?.main) {
          const mainPath = pathPolyfill.join(base, localMf.main);
          if (kindOf(mainPath) === "file") return mainPath;
          for (const ext of MAIN_FIELD_EXTENSIONS) {
            const withExt = mainPath + ext;
            if (vol.existsSync(withExt)) return withExt;
          }
        }
        for (const idx of INDEX_FILES) {
          const idxPath = pathPolyfill.join(base, idx);
          if (vol.existsSync(idxPath)) return idxPath;
        }
      }
      for (const ext of FILE_EXTENSIONS_WITH_NODE) {
        const withExt = base + ext;
        if (vol.existsSync(withExt)) return withExt;
      }
      return null;
    };

    if (id === "." || id === "..") id = id + "/";
    if (id.startsWith("./") || id.startsWith("../") || id.startsWith("/")) {
      const abs = id.startsWith("/") ? id : pathPolyfill.resolve(fromDir, id);
      const found = tryFile(abs);
      if (found) {
        resolveCache.set(cacheKey, found);
        return found;
      }

      resolveCache.set(cacheKey, null);
      const e = new Error(
        `Cannot find module '${id}' from '${fromDir}'`,
      ) as Error & { code: string };
      e.code = "MODULE_NOT_FOUND";
      throw e;
    }

    const applyBrowserRemap = (
      resolved: string,
      manifest: PackageManifest,
      pkgRoot: string,
    ): string | null => {
      if (!manifest.browser || typeof manifest.browser !== "object")
        return resolved;
      const map = manifest.browser as Record<string, string | false>;
      const rel = "./" + pathPolyfill.relative(pkgRoot, resolved);
      const relNoExt = rel.replace(/\.(js|json|cjs|mjs)$/, "");
      for (const k of [rel, relNoExt]) {
        if (k in map) {
          if (map[k] === false) return null;
          return tryFile(pathPolyfill.join(pkgRoot, map[k] as string));
        }
      }
      return resolved;
    };

    const tryNodeModules = (nmDir: string, moduleId: string): string | null => {
      // nothing resolves under a node_modules that isn't there: skip the
      // manifest and ~10 extension probes for each ancestor without one
      if (!vol.existsSync(nmDir)) return null;
      const parts = moduleId.split("/");
      const pkgName =
        parts[0].startsWith("@") && parts.length > 1
          ? `${parts[0]}/${parts[1]}`
          : parts[0];

      const pkgRoot = pathPolyfill.join(nmDir, pkgName);
      const mfPath = pathPolyfill.join(pkgRoot, "package.json");
      const manifest = readManifest(mfPath);

      if (manifest) {
        let exportsResolved = false;
        if (manifest.exports) {
          const subpath =
            moduleId === pkgName
              ? "."
              : "./" + moduleId.slice(pkgName.length + 1);

          // Custom export conditions from --conditions flag / NODE_OPTIONS
          const extraConditions: string[] = [];
          const execArgv: string[] = proc.execArgv || [];
          for (let ai = 0; ai < execArgv.length; ai++) {
            const arg = execArgv[ai];
            if (arg === "--conditions" || arg === "-C") {
              if (ai + 1 < execArgv.length)
                extraConditions.push(execArgv[++ai]);
            } else if (arg.startsWith("--conditions=")) {
              extraConditions.push(arg.slice("--conditions=".length));
            }
          }
          const nodeOpts = proc.env?.NODE_OPTIONS || "";
          const condMatch = nodeOpts.matchAll(/(?:--conditions[= ]|-C )(\S+)/g);
          for (const m of condMatch) extraConditions.push(m[1]);
          const condExtra =
            extraConditions.length > 0 ? { conditions: extraConditions } : {};

          // for WASM packages prefer Node.js conditions — browser entry needs native Worker(url) or async init, Node.js entry uses polyfilled worker_threads and sync init
          const isWasmPkg = pkgName.includes("wasm32-wasi") || pkgName.endsWith("-wasm") || (Array.isArray((manifest as any).cpu) && (manifest as any).cpu.includes("wasm32"));
          const baseSets: Record<string, unknown>[] = isWasmPkg
            ? [
                { node: true, require: true, ...condExtra },
                { require: true, ...condExtra },
                { node: true, import: true, ...condExtra },
                { import: true, ...condExtra },
              ]
            : preferEsm && !REQUIRE_FIRST_PACKAGES.has(pkgName)
            ? [
                { node: true, import: true, ...condExtra },
                { browser: true, import: true, ...condExtra },
                { import: true, ...condExtra },
                { node: true, require: true, ...condExtra },
                { browser: true, require: true, ...condExtra },
                { require: true, ...condExtra },
              ]
            : [
                { node: true, require: true, ...condExtra },
                { browser: true, require: true, ...condExtra },
                { require: true, ...condExtra },
                { node: true, import: true, ...condExtra },
                { browser: true, import: true, ...condExtra },
                { import: true, ...condExtra },
              ];

          for (const conds of baseSets) {
            try {
              const resolved = resolveExports(manifest, subpath, conds);
              if (resolved?.length) {
                const full = pathPolyfill.join(pkgRoot, resolved[0]);
                const found = tryFile(full);
                if (found) {
                  if (found.endsWith(".cjs")) {
                    try {
                      // a stub that only throws: its first statement is
                      // enough, no need to decode the whole file
                      const bytes = vol.readFileSync(found);
                      let content = new TextDecoder().decode(bytes.subarray(0, 512));
                      if (content.trim() === "" && bytes.length > 512) {
                        content = vol.readFileSync(found, "utf8");
                      }
                      if (content.trimStart().startsWith("throw ")) continue;
                    } catch {
                      /* proceed */
                    }
                  }
                  exportsResolved = true;
                  return found;
                }
              }
            } catch {
              /* try next */
            }
          }
        }

        if (!exportsResolved && pkgName === moduleId) {
          let entry: string | undefined;
          // for WASM packages prefer Node.js "main" over "browser" — same reason as above (browser entry needs native Worker(url) or async init)
          const isWasmPkg = pkgName.includes("wasm32-wasi") || pkgName.endsWith("-wasm") || (Array.isArray((manifest as any).cpu) && (manifest as any).cpu.includes("wasm32"));
          if (!isWasmPkg && typeof manifest.browser === "string") entry = manifest.browser;
          if (!entry && manifest.module) entry = manifest.module as string;
          if (!entry) entry = manifest.main || "index.js";
          let found = tryFile(pathPolyfill.join(pkgRoot, entry));
          // apply browser field object remapping (e.g. lightningcss maps "./node/index.js" to "./browser.js")
          if (found && !isWasmPkg) {
            const remapped = applyBrowserRemap(found, manifest, pkgRoot);
            if (remapped === null) found = null; // browser: { "./file": false } means "ignore"
            else if (remapped !== found) found = remapped;
          }
          if (found) return found;
        }
      }

      const directPath = pathPolyfill.join(nmDir, moduleId);
      return tryFile(directPath);
    };

    let searchDir = fromDir;
    while (searchDir !== "/") {
      const nmDir = pathPolyfill.join(searchDir, "node_modules");
      const found = tryNodeModules(nmDir, id);
      if (found) {
        resolveCache.set(cacheKey, found);
        return found;
      }
      searchDir = pathPolyfill.dirname(searchDir);
    }

    const rootFound = tryNodeModules("/node_modules", id);
    if (rootFound) {
      resolveCache.set(cacheKey, rootFound);
      return rootFound;
    }

    // Fallback: resolve from cwd (handles modules loaded from temp/bundled locations)
    const cwd = proc.cwd();
    // (a cwd at or above fromDir: the walk above already probed every
    // directory this one would)
    if (cwd !== fromDir && cwd !== "/" && !fromDir.startsWith(cwd + "/")) {
      let fallbackDir = cwd;
      while (fallbackDir !== "/" && fallbackDir !== fromDir) {
        const nmDir = pathPolyfill.join(fallbackDir, "node_modules");
        const found = tryNodeModules(nmDir, id);
        if (found) {
          resolveCache.set(cacheKey, found);
          return found;
        }
        fallbackDir = pathPolyfill.dirname(fallbackDir);
      }
    }

    resolveCache.set(cacheKey, null);
    const e = new Error(
      `Cannot find module '${id}' from '${fromDir}'`,
    ) as Error & { code: string };
    e.code = "MODULE_NOT_FOUND";
    throw e;
  };

  // `viaImport`: loaded for a static import or import() whose importer can
  // wait, so top-level await in it runs natively (see preloadImports)
  const loadModule = (
    resolved: string,
    parentRecord?: ModuleRecord,
    viaImport = false,
  ): ModuleRecord => {
    if (cache[resolved]) return cache[resolved];

    // Package dedup: reuse first instance of name@version:path to prevent
    // "Cannot use X from another module or realm" errors
    const nmIdx = resolved.lastIndexOf("/node_modules/");
    // installed package this module belongs to: its transforms are shared
    // with other processes through the main thread's transform store
    let sharedScope: string | null = null;
    let sharedRel = "";
    if (nmIdx !== -1) {
      const afterNm = resolved.slice(nmIdx + "/node_modules/".length);
      const parts = afterNm.split("/");
      const pkgName = parts[0].startsWith("@")
        ? parts[0] + "/" + parts[1]
        : parts[0];
      const pkgDir = resolved.slice(0, nmIdx) + "/node_modules/" + pkgName;
      const pkgJson = readManifest(pkgDir + "/package.json");
      if (pkgJson) {
        sharedScope = `${transformSalt()}|${pkgName}@${pkgJson.version || "0.0.0"}`;
        sharedRel = afterNm.slice(pkgName.length + 1);
        // Include file path so different subpath exports (svelte vs svelte/compiler) aren't deduped
        let identity =
          pkgName + "@" + (pkgJson.version || "0.0.0") + ":" + afterNm;
        let canonical = _pkgIdentityMap[identity];
        if (canonical && canonical !== resolved) {
          // (both paths end in afterNm, which starts with the package name)
          const canonicalPkgDir = canonical.slice(0, canonical.length - afterNm.length) + pkgName;
          const view = depViewOf(pkgDir, pkgJson);
          if (view !== depViewOf(canonicalPkgDir, pkgJson)) {
            // a copy seeing other dependencies: shared only with its likes
            identity += "|" + view;
            canonical = _pkgIdentityMap[identity];
          }
        }
        if (!canonical) {
          _pkgIdentityMap[identity] = resolved;
        } else if (canonical !== resolved) {
          // Only reuse fully-loaded modules — returning mid-execution ones causes "X is not a function"
          if (cache[canonical] && cache[canonical].loaded) {
            cache[resolved] = cache[canonical];
            return cache[canonical];
          }
        }
      }
    }

    const _loadDepth = ((globalThis as any).__loadModuleDepth ?? 0) + 1;
    (globalThis as any).__loadModuleDepth = _loadDepth;

    const record: ModuleRecord = {
      id: resolved,
      filename: resolved,
      exports: {},
      loaded: false,
      children: [],
      paths: [],
      parent: parentRecord ?? null,
    };
    if (parentRecord) parentRecord.children.push(record);

    cache[resolved] = record;

    if (resolved.endsWith(".json")) {
      const raw = readModuleSource(resolved);
      record.exports = JSON.parse(raw);
      record.loaded = true;
      return record;
    }

    // Native .node addons cannot run in the browser — throw so that
    // callers (e.g. napi-rs packages) fall back to their WASM build.
    if (resolved.endsWith(".node")) {
      delete cache[resolved];
      const e = new Error(
        `Cannot load native addon '${resolved}' — native .node binaries are not supported in the browser`,
      ) as Error & { code: string };
      e.code = "ERR_DLOPEN_FAILED";
      throw e;
    }

    // raw .wasm bytes — napi-rs loaders read these via fs.readFileSync and feed them to WebAssembly.instantiate
    if (resolved.endsWith(".wasm")) {
      record.exports = vol.readFileSync(resolved);
      record.loaded = true;
      return record;
    }

    const rawSource = readModuleSource(resolved);
    const dir = pathPolyfill.dirname(resolved);
    const moduleExportName = pickModuleExportName(rawSource);

    const sourceDigest = contentDigest(rawSource);
    const codeCacheKey = `${resolved}|${sourceDigest}`;
    // one cache entry per module: its flags, then its code (see
    // encodeCachedTransform), so the flags can't be evicted apart from it
    let processedCode: string | undefined;
    let moduleHasTLA = false;
    // output of the lexer fast path is re-derived through the full AST path
    // if V8 rejects it (see the eval below)
    let usedFastPath = false;
    // whether moduleHasTLA is known (cached or computed with the transform)
    let tlaKnown = false;
    const cachedTransform = codeCache?.get(codeCacheKey);
    if (cachedTransform !== undefined) {
      const flags = cachedTransform.charCodeAt(0) - CACHED_FLAGS_BASE;
      if (flags >= 0 && flags < 8) {
        moduleHasTLA = (flags & 1) !== 0;
        usedFastPath = (flags & 2) !== 0;
        processedCode = (flags & FLAG_SAME_AS_SOURCE) !== 0 ? rawSource : cachedTransform.slice(1);
        tlaKnown = true;
      }
    }

    const transformSource = (allowFast: boolean): void => {
      processedCode = rawSource;
      usedFastPath = false;
      processedCode = blankShebang(processedCode);
      if (isTypeScriptFile(resolved)) {
        processedCode = stripTypeScript(processedCode, resolved);
      }
      const fast =
        allowFast && !deAsyncImports
          ? fastCommonJsTransform(processedCode, resolved, isTypeModuleDir)
          : null;
      if (fast !== null) {
        processedCode = fast;
        moduleHasTLA = false;
        usedFastPath = true;
      } else if (resolved.endsWith(".cjs")) {
        // CJS: only rewrite import()/import.meta via AST, skip full ESM conversion
        try {
          const cjsAst = acorn.parse(processedCode, {
            ecmaVersion: "latest",
            sourceType: "script",
            allowImportExportEverywhere: true,
          });
          const cjsPatches: Array<[number, number, string]> = [];
          const walkCjs = (node: any) => {
            if (!node || typeof node !== "object") return;
            if (Array.isArray(node)) {
              for (const c of node) walkCjs(c);
              return;
            }
            if (typeof node.type !== "string") return;
            if (node.type === "ImportExpression") {
              cjsPatches.push([node.start, node.start + 6, "__asyncLoad"]);
            }
            if (
              node.type === "MetaProperty" &&
              node.meta?.name === "import" &&
              node.property?.name === "meta"
            ) {
              // Use the wrapper's $importMeta binding (resolve/main included)
              cjsPatches.push([node.start, node.end, "import_meta"]);
            }
            for (const key of Object.keys(node)) {
              if (key === "type" || key === "start" || key === "end") continue;
              const val = node[key];
              if (val && typeof val === "object") walkCjs(val);
            }
          };
          walkCjs(cjsAst);
          processedCode = applyPatches(processedCode!, cjsPatches);
        } catch {
          /* can't parse — leave untransformed */
        }
      } else {
        const converted = convertModuleSyntaxDetailed(
          processedCode,
          resolved,
          moduleExportName,
        );
        processedCode = converted.code;
        moduleHasTLA = converted.hasTLA;
      }
      if (codeCache) {
        codeCache.set(
          codeCacheKey,
          encodeCachedTransform(processedCode === rawSource ? null : processedCode!, moduleHasTLA, usedFastPath),
        );
        tlaKnown = true;
      }
    };

    const sharedTransforms = sharedScope ? getSharedTransformClient() : null;
    const sharedKey = sharedTransforms
      ? `${sharedRel}|${rawSource.length}|${sourceDigest}`
      : "";
    if (processedCode === undefined && sharedTransforms) {
      const hit = takeSharedTransform(sharedTransforms, sharedScope!, sharedKey);
      if (hit) {
        const same = (hit[1] & FLAG_SAME_AS_SOURCE) !== 0;
        processedCode = same ? rawSource : hit[0];
        moduleHasTLA = (hit[1] & 1) !== 0;
        usedFastPath = (hit[1] & 2) !== 0;
        if (codeCache) {
          // the shared store keeps the code; a local copy would only double
          // what this process already holds (only the tiny "unchanged" mark)
          if (same) codeCache.set(codeCacheKey, encodeCachedTransform(null, moduleHasTLA, usedFastPath));
          tlaKnown = true;
        }
      }
    }
    const publishTransform = (): void => {
      if (!sharedTransforms) return;
      const same = processedCode === rawSource;
      // a transform that baked this file's absolute location in (the regex
      // fallback's import.meta values) only fits this path: keep it local
      if (!same && processedCode!.includes(dir) && !rawSource.includes(dir)) return;
      sharedTransforms.put(
        sharedScope!,
        sharedKey,
        same ? "" : processedCode!,
        (moduleHasTLA ? 1 : 0) | (usedFastPath ? 2 : 0) | (same ? FLAG_SAME_AS_SOURCE : 0),
      );
      // published: repeat loads get it from the shared store, the local cache
      // needn't hold a second copy of the code
      if (!same) codeCache?.delete(codeCacheKey);
    };
    if (processedCode === undefined) {
      transformSource(true);
      publishTransform();
    }

    const isCjs = resolved.endsWith(".cjs");
    let useFullDeAsync = false;
    // top-level await that runs natively, the module evaluating asynchronously
    let asyncEval = false;
    let childResolver!: ResolverFn;
    const finishTransform = (): void => {
      if (!isCjs && !tlaKnown) {
        moduleHasTLA = hasTopLevelAwait(processedCode!);
      }
      asyncEval = viaImport && moduleHasTLA && !isCjs;
      // required instead (require() can't wait), top-level await is unwrapped
      // synchronously and so is everything this module imports
      useFullDeAsync = deAsyncImports || (moduleHasTLA && !asyncEval);
      // Without top-level await (and outside de-async mode) the strip is a
      // no-op, so skip its full re-parse. A module with top-level await gets
      // its own async functions de-asynced only for calls its awaits unwrap.
      if (!isCjs && useFullDeAsync)
        processedCode = stripTopLevelAwait(
          processedCode!,
          deAsyncImports ? "full" : "scoped",
        );

      childResolver = buildResolver(
        vol,
        fsBridge,
        proc,
        dir,
        cache,
        opts,
        codeCache,
        useFullDeAsync,
        viaImport && !useFullDeAsync,
      );
      childResolver.cache = cache;
      childResolver._ownerRecord = record;
    };
    finishTransform();

    const wrappedConsole = consoleOf(proc, opts.onConsole);

    try {
      let wrapper = buildModuleWrapper(processedCode!, resolved, { moduleExportName, async: asyncEval });

      let fn;
      try {
        fn = (0, eval)(wrapper);
      } catch (syntaxErr) {
        if (usedFastPath && syntaxErr instanceof SyntaxError) {
          // The lexer classified this as CommonJS but V8 disagrees (e.g.
          // top-level await in a script-looking file). Re-derive it through
          // the full AST transform.
          transformSource(false);
          publishTransform();
          finishTransform();
          wrapper = buildModuleWrapper(processedCode!, resolved, { moduleExportName, async: asyncEval });
          try {
            fn = (0, eval)(wrapper);
          } catch (retryErr) {
            const msg =
              retryErr instanceof Error ? retryErr.message : String(retryErr);
            throw new SyntaxError(`${msg} (in ${resolved})`);
          }
        } else {
          const msg =
            syntaxErr instanceof Error ? syntaxErr.message : String(syntaxErr);
          throw new SyntaxError(`${msg} (in ${resolved})`);
        }
      }

      const asyncLoader = makeDynamicLoader(childResolver);
      if (isEsModule(processedCode!, resolved, isTypeModuleDir(dir))) startNamespace(record);
      const evaluate = (): unknown =>
        fn(
          record.exports,
          childResolver,
          record,
          resolved,
          dir,
          proc,
          wrappedConsole,
          importMetaForModule(childResolver, resolved, dir),
          asyncLoader,
          syncAwait,
          syncAwaitFn,
          SyncPromiseClass,
        )();

      // Imported where the importer can wait: an import of a module still
      // evaluating asynchronously makes this one wait for it too (and so its
      // importers, up to the entry or the import() that can wait)
      const evaluating = runModuleBody(evaluate, asyncEval, () =>
        childResolver.preloadImports(staticImportsOf(processedCode!, moduleExportName)),
      );
      if (evaluating) {
        const evaluation = evaluating.then(
          () => {
            pendingEvaluations.delete(record);
            record.loaded = true;
            patchFetchNodeAdapterExports(record.exports as Record<string, unknown>);
            settleLiveImports(record);
          },
          (err) => {
            pendingEvaluations.delete(record);
            if (cache[resolved] === record) delete cache[resolved];
            throw err;
          },
        );
        pendingEvaluations.set(record, evaluation);
        (globalThis as any).__loadModuleDepth = _loadDepth - 1;
        return record;
      }

      record.loaded = true;
      patchFetchNodeAdapterExports(
        record.exports as Record<string, unknown>,
      );
      (globalThis as any).__loadModuleDepth = _loadDepth - 1;
      settleLiveImports(record);
    } catch (err) {
      (globalThis as any).__loadModuleDepth = _loadDepth - 1;
      delete cache[resolved];
      // >8MB WASM: retry with async compilation APIs
      const errMsg = err instanceof Error ? err.message : String(err);
      if (
        errMsg.includes("disallowed on the main thread") ||
        errMsg.includes("buffer size is larger than") ||
        errMsg.includes("__WASM_COMPILE_PENDING__")
      ) {
        let asyncCode = processedCode!;
        asyncCode = asyncCode.replace(
          /new\s+WebAssembly\.Module\b/g,
          "await __wasmCompile",
        );
        asyncCode = asyncCode.replace(
          /new\s+WebAssembly\.Instance\b/g,
          "await __wasmInstantiate",
        );

        const asyncWrapper = buildModuleWrapper(asyncCode, resolved, {
          async: true,
          useNativePromise: true,
          includeViteVars: false,
          hideBrowserGlobals: false,
          wasmHelpers: true,
          moduleExportName,
        });
        try {
          const asyncFn = (0, eval)(asyncWrapper);
          const asyncLoader = makeDynamicLoader(childResolver);
          const wasmReady = asyncFn(
            record.exports,
            childResolver,
            record,
            resolved,
            dir,
            proc,
            wrappedConsole,
            importMetaForModule(childResolver, resolved, dir),
            asyncLoader,
            syncAwait,
            syncAwaitFn,
            SyncPromiseClass,
          )();
          record.loaded = true;
          patchFetchNodeAdapterExports(
            record.exports as Record<string, unknown>,
          );
          (record as any).__wasmReady = wasmReady;
          cache[resolved] = record;
        } catch (retryErr) {
          if (err instanceof Error && !err.message.includes("(in /")) {
            err.message = `${err.message} (in ${resolved})`;
          }
          throw err;
        }
        return record;
      }

      if (err instanceof Error && !err.message.includes("(in /")) {
        err.message = `${err.message} (in ${resolved})`;
      }
      throw err;
    }

    return record;
  };

  // require(id); `viaImport` loads it for an import that can wait on it
  // (see loadModule). `resolver` below is typed as ResolverFn only after
  // resolve/cache/extensions/main are attached — defineProperty(main) is
  // invisible to the checker at declaration.
  const requireFrom = (id: string, viaImport: boolean, preferEsm = viaImport): unknown => {
    if (typeof id !== "string") {
      // Match real Node.js error: TypeError with ERR_INVALID_ARG_TYPE code
      const err: any = new TypeError(
        `The "id" argument must be of type string. Received ${id === null ? "null" : typeof id}`,
      );
      err.code = "ERR_INVALID_ARG_TYPE";
      throw err;
    }
    if (id.startsWith("node:")) id = id.slice(5);

    if (id === "fs") return fsBridge;
    if (id === "fs/promises") return fsBridge.promises;
    if (id === "process") return proc;
    if (id === "console") return consoleOf(proc, opts.onConsole);
    if (id === "zlib") {
      // brotli WASM is lazy now — kick the load on first require so sync
      // brotli APIs are usually ready by the time code calls them
      compressionPolyfill.preloadBrotli().catch(() => {});
      return CORE_MODULES["zlib"];
    }
    if (id === "sqlite") {
      sqlitePolyfill.preloadSqlite().catch(() => {});
      return CORE_MODULES["sqlite"];
    }
    if (id === "worker_threads") {
      if (opts.workerThreadsOverride) {
        const base = CORE_MODULES["worker_threads"];
        const override = Object.assign(
          Object.create(null),
          base,
          opts.workerThreadsOverride,
        );
        override.default = override;
        return override;
      }
      return CORE_MODULES["worker_threads"];
    }
    if (id === "module") {
      // Per-engine Module so fork() doesn't clobber parent's _resolveFilename
      const OrigModule = moduleSysPolyfill.Module;

      function PerEngineModule(this: any, mid?: string, parent?: any) {
        OrigModule.call(this, mid, parent);
      }
      withName("Module", PerEngineModule);
      PerEngineModule.prototype = OrigModule.prototype;

      const liveCreateRequire = (from: string) => {
        let fromPath = from;
        if (from.startsWith("file://")) {
          fromPath = decodeURIComponent(from.slice(7));
          if (fromPath.startsWith("/") && fromPath[2] === ":")
            fromPath = fromPath.slice(1);
        }
        const childDir = pathPolyfill.dirname(fromPath);
        const child = buildResolver(
          vol,
          fsBridge,
          proc,
          childDir,
          cache,
          opts,
          codeCache,
          deAsyncImports,
        );
        child.cache = cache;
        return child;
      };

      PerEngineModule.createRequire = liveCreateRequire;
      PerEngineModule._cache = cache;
      PerEngineModule._resolveFilename = (
        request: string,
        parent?: any,
        isMain?: boolean,
        options?: any,
      ) => {
        if (typeof request !== "string") {
          const err: any = new Error(`Cannot find module '${request}'`);
          err.code = "MODULE_NOT_FOUND";
          throw err;
        }
        if (options?.paths && Array.isArray(options.paths)) {
          for (const p of options.paths) {
            try {
              return resolveId(request, p);
            } catch {
              /* try next */
            }
          }
        }
        if (parent?.paths && Array.isArray(parent.paths)) {
          for (const p of parent.paths) {
            try {
              const dir = p.endsWith("/node_modules")
                ? pathPolyfill.dirname(p)
                : p;
              return resolveId(request, dir);
            } catch {
              /* try next */
            }
          }
        }
        const fromDir = parent?.filename
          ? pathPolyfill.dirname(parent.filename)
          : baseDir;
        try {
          return resolveId(request, fromDir);
        } catch {
          const err: any = new Error(`Cannot find module '${request}'`);
          err.code = "MODULE_NOT_FOUND";
          throw err;
        }
      };
      PerEngineModule._load = (
        request: string,
        parent?: any,
        isMain?: boolean,
      ) => {
        try {
          return resolver(request);
        } catch {
          return moduleSysPolyfill._load(request, parent, isMain);
        }
      };

      PerEngineModule.builtinModules = moduleSysPolyfill.builtinModules;
      PerEngineModule.isBuiltin = moduleSysPolyfill.isBuiltin;
      PerEngineModule._extensions = moduleSysPolyfill._extensions;
      PerEngineModule._pathCache = moduleSysPolyfill._pathCache;
      PerEngineModule._nodeModulePaths = moduleSysPolyfill._nodeModulePaths;
      PerEngineModule._findPath = moduleSysPolyfill._findPath;
      PerEngineModule.syncBuiltinESMExports =
        moduleSysPolyfill.syncBuiltinESMExports;
      PerEngineModule.findSourceMap = moduleSysPolyfill.findSourceMap;
      PerEngineModule.SourceMap = moduleSysPolyfill.SourceMap;
      PerEngineModule.constants = moduleSysPolyfill.constants;
      PerEngineModule.enableCompileCache = moduleSysPolyfill.enableCompileCache;
      PerEngineModule.flushCompileCache = moduleSysPolyfill.flushCompileCache;
      PerEngineModule.getCompileCacheDir = moduleSysPolyfill.getCompileCacheDir;
      PerEngineModule.stripTypeScriptTypes =
        moduleSysPolyfill.stripTypeScriptTypes;
      PerEngineModule.findPackageJSON = function (
        specifier: unknown,
        base: unknown = "data:",
      ) {
        if (arguments.length === 0) {
          throw nodeError(
            TypeError,
            "ERR_MISSING_ARGS",
            'The "specifier" argument must be specified',
          );
        }
        return findPackageJSON(vol, specifier, base);
      };
      PerEngineModule.wrap = moduleSysPolyfill.wrap;
      PerEngineModule.wrapper = moduleSysPolyfill.wrapper;
      PerEngineModule.Module = PerEngineModule;
      PerEngineModule.runMain = OrigModule.runMain;
      PerEngineModule._preloadModules = OrigModule._preloadModules;
      PerEngineModule._initPaths = OrigModule._initPaths;
      PerEngineModule.globalPaths = OrigModule.globalPaths;
      (PerEngineModule as any).default = PerEngineModule;
      return PerEngineModule;
    }
    // inject VFS-backed fs into WASI so any napi-rs .wasi.cjs loader gets filesystem access
    if (id === "wasi") {
      const origWASI = wasiPolyfill.WASI;
      return {
        ...wasiPolyfill,
        WASI: function WASIWithFs(this: any, options?: any) {
          const opts = { ...options };
          if (!opts.fs) opts.fs = fsBridge;
          return new (origWASI as any)(opts);
        },
      };
    }

    if (CORE_MODULES[id]) return CORE_MODULES[id];

    let resolved: string;
    try {
      resolved = resolveId(id, baseDir, preferEsm);
    } catch (resolveErr: any) {
      if (
        resolveErr?.code === "MODULE_NOT_FOUND" &&
        !id.startsWith("./") &&
        !id.startsWith("../")
      ) {
        // --- Determine WASM alternative package name(s) to try ---
        const wasmAlts: string[] = [];

        if (id.includes("wasm32-wasi")) {
          // Explicit wasm32-wasi package — auto-install as-is
          wasmAlts.push(id);
        } else {
          // Platform-specific native package pattern:
          //   {name}-{platform}-{arch}[-{abi}]
          // e.g. lightningcss-linux-x64-gnu, @pkg/core-darwin-arm64
          const platformRe =
            /^(.+)-(darwin|linux|win32|freebsd|android|sunos)-(x64|x86|arm64|arm|ia32|s390x|ppc64|mips64el|riscv64)(-[a-z]+)?$/;
          const m = id.match(platformRe);
          if (m) {
            const baseName = m[1]; // e.g. "lightningcss" or "@scope/pkg"
            wasmAlts.push(baseName + "-wasm32-wasi");
            wasmAlts.push(baseName + "-wasm");
          }
        }

        // Try resolving any of the WASM alternatives (already installed)
        for (const alt of wasmAlts) {
          resolveCache.delete(`${baseDir}|${alt}|${preferEsm ? "import" : "require"}`);
          let altExports: unknown;
          try {
            const altResolved = resolveId(alt, baseDir, preferEsm);
            altExports = loadModule(altResolved, resolver._ownerRecord).exports;
          } catch (altErr: any) {
            if (altErr instanceof AsyncModuleInitializationRequired) throw altErr;
            // not installed yet
            continue;
          }
          // A napi-rs binding that names its target (`__napiBindingTarget`, as newer napi-rs loaders do) comes with a
          // loader that falls back to it by itself, and that loader refuses a WASI binding in place of the native one
          // ("`__napiBindingTarget` is reserved..."). As in Node, the native package stays missing for it.
          if (altExports && Object.prototype.hasOwnProperty.call(altExports, "__napiBindingTarget")) break;
          return altExports;
        }
      }
      throw resolveErr;
    }
    if (CORE_MODULES[resolved]) return CORE_MODULES[resolved];

    // package exports resolve rolldown/parseAst to a concrete file; still
    // short-circuit so we never hit the broken binding.parse → wrap(.errors) path
    if (
      /\/rolldown\/dist\/parse-ast-index\.(mjs|js|cjs)$/.test(resolved) ||
      resolved.endsWith("/rolldown/parseAst")
    ) {
      return CORE_MODULES["rolldown/parseAst"];
    }

    let rec: ModuleRecord;
    try {
      rec = loadModule(resolved, resolver._ownerRecord, viaImport);
      lastLoaded = rec;
      lastLoadedId = id;
    } catch (loadErr: any) {
      // When a bare module fails to load (e.g. native binding not found inside
      // the module), try a WASM drop-in replacement: {name}-wasm or {name}-wasm32-wasi
      if (
        !id.startsWith("./") &&
        !id.startsWith("../") &&
        !id.startsWith("/") &&
        (loadErr?.code === "MODULE_NOT_FOUND" ||
          loadErr?.code === "ERR_DLOPEN_FAILED" ||
          (loadErr?.message &&
            /cannot\s+(find|load)\s+(module|native)/i.test(loadErr.message)))
      ) {
        const wasmAlts = [id + "-wasm32-wasi", id + "-wasm"];
        for (const alt of wasmAlts) {
          try {
            resolveCache.delete(`${baseDir}|${alt}|${preferEsm ? "import" : "require"}`);
            const altResolved = resolveId(alt, baseDir, preferEsm);
            const altRec = loadModule(altResolved, resolver._ownerRecord);
            return altRec.exports;
          } catch (altErr: any) {
            if (altErr instanceof AsyncModuleInitializationRequired) throw altErr;
            // surface WASM alt errors so they don't silently vanish
            if (altErr?.code !== "MODULE_NOT_FOUND") {
              _nativeConsole.warn(`[wasm-fallback] ${alt}:`, altErr?.message?.slice(0, 200));
            }
          }
        }
        // last resort — built-in CDN polyfill (e.g. lightningcss)
        // if it has async init(), signal the async module runner to await it and retry
        const polyfillFallback = NATIVE_PACKAGE_POLYFILLS[id] as any;
        if (polyfillFallback) {
          if (typeof polyfillFallback.init === "function") {
            const ready = typeof polyfillFallback.isReady === "function"
              ? polyfillFallback.isReady()
              : false;
            if (!ready) {
              const initResult = polyfillFallback.init();
              if (typeof initResult?.then === "function") {
                const initPromise = Promise.resolve(initResult);
                // A synchronous caller cannot observe the eventual rejection;
                // keep it attached while async callers await the same promise.
                initPromise.catch(() => {});
                throw new AsyncModuleInitializationRequired(id, initPromise);
              }
            }
          }
          return polyfillFallback;
        }
      }
      throw loadErr;
    }
    // Proxy for async WASM — reads from rec.exports at access time so
    // reassigned module.exports is picked up after compilation finishes
    if ((rec as any).__wasmReady) {
      return new Proxy(Object.create(null), {
        get(_t, prop) {
          const ex = rec.exports as any;
          if (ex && prop in ex) return ex[prop];
          return undefined;
        },
        set(_t, prop, val) {
          (rec.exports as any)[prop] = val;
          return true;
        },
        has(_t, prop) {
          return rec.exports ? prop in (rec.exports as any) : false;
        },
        ownKeys() {
          return rec.exports ? Reflect.ownKeys(rec.exports as any) : [];
        },
        getOwnPropertyDescriptor(_t, prop) {
          if (!rec.exports) return undefined;
          return forwardedDescriptor(rec.exports as any, prop);
        },
      });
    }
    return rec.exports;
  };
  // the record requireFrom() last loaded a file module for (null for core
  // modules and polyfills): how an import finds out it has to wait
  let lastLoaded: ModuleRecord | null = null;
  let lastLoadedId = "";
  const importRecord = (
    id: string,
    canWait = true,
  ): { record: ModuleRecord | null; exports: unknown; pending: Promise<void> | null } => {
    lastLoaded = null;
    let exports = requireFrom(id, canWait, true);
    const record = lastLoaded as ModuleRecord | null;
    // (not when it gave something in place of the exports, see __wasmReady)
    if (record && Object.is(exports, record.exports)) exports = importedFrom(record);
    return { record, exports, pending: record ? pendingEvaluations.get(record) ?? null : null };
  };

  const resolver = ((id: string): unknown => requireFrom(id, false)) as ResolverFn;
  resolver.importSync = (id: string): unknown => importRecord(id, false).exports;

  resolver.preloadImports = (specifiers: string[]): Promise<void> | null => {
    let waits: Promise<void>[] | null = null;
    for (const id of specifiers) {
      const { pending } = importRecord(id);
      if (pending) (waits ??= []).push(pending);
    }
    return waits && Promise.all(waits).then(() => {});
  };
  if (!deAsyncImports) resolver.importDynamic = (id) => importRecord(id);
  if (asyncImports) {
    resolver.esm = (id: string): unknown => {
      const { exports, pending } = importRecord(id);
      if (pending) throw new ImportPending(pending);
      return exports;
    };
  } else {
    resolver.esm = resolver.importSync;
  }

  resolver.resolve = (id: string, options?: { paths?: string[] }): string => {
    // CORE_MODULES also contains non-builtin package shims (for example
    // rollup and esbuild). Keep those in the normal VFS resolver so
    // require.resolve("rollup") returns /.../node_modules/rollup/... rather
    // than the bare string "rollup".
    if (moduleSysPolyfill.isBuiltin(id)) return id;
    if (options?.paths && Array.isArray(options.paths)) {
      for (const p of options.paths) {
        try {
          return resolveId(id, p);
        } catch {
          /* try next */
        }
      }
    }
    return resolveId(id, baseDir);
  };

  // `__liveImport` in the wrapper (see ESMToCJSOptions.liveImports): an
  // import reads its bindings again once a module that is still loading
  // finishes, and when one that assigns its exports later on does so. It
  // comes right after the import, so that loaded the module last.
  const liveImport = (id: string, update: (exports: unknown) => void, passesOn?: 1): void => {
    const rec = lastLoaded;
    if (!rec || id !== lastLoadedId) return;
    const own = passesOn ? (resolver._ownerRecord?.exports as object) ?? null : null;
    if (rec.loaded) {
      followExports(importedFrom(rec), update, own);
      return;
    }
    // whoever imports this module has to hear of it too
    if (own) makeLive(own);
    const settle = (exports: unknown): void => {
      if (!followExports(exports, update, own)) updateImporter(exports as object, update, own);
    };
    const pending = pendingLiveImports.get(rec);
    if (pending) pending.push(settle);
    else pendingLiveImports.set(rec, [settle]);
  };
  Object.defineProperty(resolver, "__liveImport", {
    value: Object.assign(liveImport, {
      exporter: () => liveExporter(resolver._ownerRecord!.exports as object),
    }),
  });

  resolver.cache = cache;
  resolver.extensions = {
    ".js": () => {},
    ".json": () => {},
    ".node": () => {},
    ".ts": () => {},
    ".tsx": () => {},
    ".mjs": () => {},
    ".cjs": () => {},
  };
  // Share the process entry module across child resolvers (require.main /
  // import.meta.main). Set via markResolverMain() from execute/runFileTLA.
  Object.defineProperty(resolver, "main", {
    configurable: true,
    enumerable: true,
    get: () => ((cache as any).__mainModule as ModuleRecord | null) ?? null,
    set: (mod: ModuleRecord | null) => {
      (cache as any).__mainModule = mod;
    },
  });
  return resolver;
}

function markResolverMain(resolver: ResolverFn, mod: ModuleRecord): void {
  if (resolver.main == null) resolver.main = mod;
}

// module still loading -> import binding updates of its circular importers
const pendingLiveImports = new WeakMap<
  ModuleRecord,
  Array<(exports: unknown) => void>
>();

// run once `mod` has finished loading
function settleLiveImports(mod: ModuleRecord): void {
  const exports = importedFrom(mod);
  const updates = pendingLiveImports.get(mod);
  if (!updates) return;
  pendingLiveImports.delete(mod);
  if (exports == null) return;
  for (const update of updates) update(exports);
}

// ── ScriptEngine class ──
export class ScriptEngine {
  private vol: MemoryVolume;
  private fsBridge: FsBridge;
  private proc: ProcessObject;
  private moduleRegistry: Record<string, ModuleRecord> = {};
  private opts: EngineOptions;
  private transformCache: Map<string, string>;

  constructor(vol: MemoryVolume, opts: EngineOptions = {}) {
    // Precedence: explicit injected cache > handler's LRU > plain Map
    if (opts.transformCache) {
      this.transformCache = opts.transformCache;
    } else if (opts.handler) {
      this.transformCache = opts.handler.transformCache as unknown as Map<
        string,
        string
      >;
    } else {
      this.transformCache = new Map();
    }
    // before any napi-rs / emnapi package loads: host MessagePort.ref must
    // keep the event loop alive (emnapi WaitingRequestCounter).
    threadPoolPolyfill.installHostMessagePortKeepAlive();
    perfPolyfill.installHostPerformanceExtensions();
    // Importing the browser SDK must not patch the application's promises.
    // Install the boundary only in a realm that actually executes Node code.
    installPromiseExitGuard(asyncCtxPolyfill.getNativePromiseConstructor());
    this.vol = vol;
    this.proc = buildProcessEnv({
      cwd: opts.cwd || "/",
      env: opts.env,
      onStdout: opts.onStdout,
      onStderr: opts.onStderr,
    });
    this.fsBridge = buildFileSystemBridge(vol, () => this.proc.cwd());
    ownReadFileSync.set(this.fsBridge, this.fsBridge.readFileSync);
    this.proc.loadEnvFile = (path) => {
      const file = path ?? ".env";
      if (typeof file !== "string" && !(file instanceof Uint8Array) && !file.href) {
        throw invalidArgType("path", "of type string or an instance of Buffer or URL", path);
      }
      const found = parseEnvFile(
        this.fsBridge.readFileSync(file as string, "utf8"),
      );
      const { env } = this.proc;
      // what is set already stays
      for (const name of Object.keys(found)) env[name] ??= found[name];
    };
    let requireBuiltin: ResolverFn | undefined;
    this.proc.getBuiltinModule = (id) => {
      requireString(id, "id");
      // (these are only built in with the prefix)
      if (!moduleSysPolyfill.isBuiltin(id) || /^(sea|sqlite|test|quic)$/.test(id)) return undefined;
      requireBuiltin ??= buildResolver(
        vol,
        this.fsBridge,
        this.proc,
        "/",
        this.moduleRegistry,
        this.opts,
        this.transformCache,
      );
      return requireBuiltin(id);
    };
    this.opts = opts;

    // Don't call initShellExec here — Nodepod.boot() sets up the shell with correct cwd
    import("./polyfills/child_process.js")
      .then((mod) => {
        _shellExecPolyfill = mod;
        _initShellExec = mod.initShellExec;
      })
      .catch(() => {
        /* shell unavailable in this environment */
      });
    watcherPolyfill.setVolume(vol);
    scannerPolyfill.setVolume(vol);
    sqlitePolyfill.setVolume(vol);
    sqlitePolyfill.setSqliteCwd(opts.cwd ?? "/");
    esbuildPolyfill.setVolume(vol);
    rollupPolyfill.setVFSBridge(
      (path, opts) => vol.mkdirSync(path, opts),
      (path, data) => vol.writeFileSync(path, data),
    );

    (globalThis as any).__nodepodVolume = vol;

    // generic napi-rs WASI worker hook — overrides Worker constructor to detect wasi-worker.mjs scripts and spawn them as real Web Workers with bundled deps, everything else falls back to the fork-based worker
    // works for any napi-rs WASM package
    {
      const resolverForWorker = (id: string, fromDir: string): string => {
        const r = buildResolver(vol, this.fsBridge, this.proc, fromDir, this.moduleRegistry, this.opts, this.transformCache);
        return r.resolve(id);
      };
      const workerFactory = createNapiWorkerFactory(
        vol,
        resolverForWorker,
        this.proc.env as Record<string, string>,
        this.fsBridge,
        threadPoolPolyfill.getWorkerThreadForkCallback(),
        this.opts.enableSharedArrayBuffer ?? true,
      );
      threadPoolPolyfill.setWorkerConstructorOverride((self, script, opts) => {
        workerFactory.call(self, script, opts);
      });
      // prewarm now while the parent thread is free. chrome wont schedule
      // child workers spawned from a parent thats about to Atomics.wait
    }

    // Next.js createAsyncLocalStorage() prefers globalThis.AsyncLocalStorage over
    // require('async_hooks'). Install our propagation-aware polyfill so
    // workUnitAsyncStorage / workAsyncStorage survive await boundaries (the
    // first storage constructed installs the context tracking).
    if (!(globalThis as any).AsyncLocalStorage?.__nodepodAsyncCtx) {
      (globalThis as any).AsyncLocalStorage = asyncCtxPolyfill.AsyncLocalStorage;
      ((globalThis as any).AsyncLocalStorage as any).__nodepodAsyncCtx = true;
    }

    // Intercept fetch() for file:// URLs — serve from VFS instead of network.
    // napi-rs wasm32-wasi packages use fetch(new URL('file.wasm', import.meta.url))
    // which browsers block. This patches fetch to read from the in-memory filesystem.
    // every fetch also registers a FetchRequest Handle so the loop stays
    // alive until the request settles. matches node's undici.
    if (!(globalThis.fetch as any).__nodepodPatched) {
      const origFetch = globalThis.fetch.bind(globalThis);
      const patchedFetch = (
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const handle = getRegistry().register("FetchRequest");
        const doFetch = (): Promise<Response> => {
          let url: string | undefined;
          if (typeof input === "string") url = input;
          else if (input instanceof URL) url = input.href;
          else if (input instanceof Request) url = input.url;

          if (url?.startsWith("file://")) {
            // Convert file:// URL to VFS path
            let vfsPath: string;
            try {
              vfsPath = decodeURIComponent(new URL(url).pathname);
            } catch {
              vfsPath = decodeURIComponent(url.slice(7));
            }
            const v = (globalThis as any).__nodepodVolume as
              | MemoryVolume
              | undefined;
            if (v) {
              const wasmPath =
                vfsPath.endsWith(".wasm") && vfsPath.includes("/node_modules/")
                  ? resolveWasmAssetPath(v, vfsPath)
                  : vfsPath;
              try {
                const data = v.readFileSync(wasmPath);
                const bytes =
                  data instanceof Uint8Array
                    ? data
                    : new TextEncoder().encode(String(data));
                const contentType = wasmPath.endsWith(".wasm")
                  ? "application/wasm"
                  : "application/octet-stream";
                return Promise.resolve(
                  new Response(
                    bytes.buffer.slice(
                      bytes.byteOffset,
                      bytes.byteOffset + bytes.byteLength,
                    ) as ArrayBuffer,
                    {
                      status: 200,
                      headers: { "Content-Type": contentType },
                    },
                  ),
                );
              } catch {
                // .wasm under node_modules that aren't in the VFS (big binaries that didn't extract), pull from CDN
                const cdnUrl = buildCdnWasmUrl(v, wasmPath);
                if (cdnUrl) {
                  return origFetch(cdnUrl).then((resp) => {
                    if (resp.ok) {
                      try {
                        // overlap compile with the caller's byte read, and
                        // persist to VFS so the next read skips the network
                        const forCompile =
                          typeof WebAssembly !== "undefined" &&
                          typeof WebAssembly.compileStreaming === "function"
                            ? resp.clone()
                            : null;
                        const forBytes = resp.clone();
                        (async () => {
                          const streaming = forCompile
                            ? WebAssembly.compileStreaming(forCompile)
                            : null;
                          streaming?.catch(() => {});
                          const bytes = new Uint8Array(await forBytes.arrayBuffer());
                          try {
                            const dir =
                              wasmPath.substring(0, wasmPath.lastIndexOf("/")) || "/";
                            v.mkdirSync(dir, { recursive: true });
                            v.writeFileSync(wasmPath, bytes);
                          } catch { /* best-effort */ }
                          if (streaming && bytes.byteLength >= PRECOMPILE_THRESHOLD) {
                            try {
                              registerCompiledModule(bytes, await streaming);
                            } catch {
                              precompileWasm(bytes);
                            }
                          } else {
                            precompileWasm(bytes);
                          }
                        })().catch(() => {});
                      } catch { /* clone unsupported — plain passthrough */ }
                    }
                    return resp;
                  });
                }
                return Promise.resolve(
                  new Response("Not found", { status: 404 }),
                );
              }
            }
          }
          // http://localhost:PORT/... from inside a pod: deliver to the
          // virtual server on that port (this worker's or a sibling's), the
          // way node's fetch reaches a local socket. falls through to the
          // network when nothing listens there.
          const local = url ? parseLoopbackHttpUrl(url) : null;
          if (local) {
            return fetchVirtualServer(input, init, local).then((resp) =>
              resp ?? origFetch(input, init),
            );
          }
          // cross-origin targets go through the configured CORS proxy (if
          // any), like http.request does: pages like github.com's send no
          // CORS headers, so a browser can't read them directly
          const proxied = url ? proxyUrlForFetch(url) : null;
          if (proxied) {
            return origFetch(
              input instanceof Request ? new Request(proxied, input) : proxied,
              init,
            );
          }
          return origFetch(input, init);
        };
        return doFetch().then(
          (resp) => {
            handle.close();
            return trackFetchBodyConsumption(resp);
          },
          (err) => {
            handle.close();
            throw err;
          },
        );
      };
      (globalThis as any).fetch = Object.assign(patchedFetch, {
        __nodepodPatched: true,
      });
    }

    // bundlers (rolldown, rollup, Vite) prefix virtual module paths with null bytes (\0module, %00module), but Chrome's URL constructor rejects those — sanitize while keeping the virtual semantics
    // Chrome also reads `file:/abs` as host "abs": parse file: URLs like node
    if (!(globalThis.URL as any).__nodepodPatched) {
      const OrigURL = globalThis.URL;
      const PatchedURL = function URL(this: any, url: string, base?: string) {
        url = urlPolyfill.toNodeFileUrl(url);
        base = urlPolyfill.toNodeFileUrl(base);
        try {
          if (base !== undefined) return new OrigURL(url, base);
          return new OrigURL(url);
        } catch (e: any) {
          if (typeof url === "string" && (url.includes("%00") || url.includes("\0"))) {
            const sanitized = url
              .replace(/%00/g, "__v_nul__")
              .replace(/\0/g, "__v_nul__")
              // file:// absolute paths need three slashes
              .replace(/^file:\/\/([^/])/, "file:///$1");
            if (base !== undefined) return new OrigURL(sanitized, base);
            return new OrigURL(sanitized);
          }
          throw e;
        }
      } as any;
      PatchedURL.prototype = OrigURL.prototype;
      PatchedURL.createObjectURL = OrigURL.createObjectURL?.bind(OrigURL);
      PatchedURL.revokeObjectURL = OrigURL.revokeObjectURL?.bind(OrigURL);
      PatchedURL.canParse = (OrigURL as any).canParse?.bind(OrigURL);
      (PatchedURL as any).__nodepodPatched = true;
      (globalThis as any).URL = PatchedURL;
    }

    // Browsers disallow sync WebAssembly.Module() for >8MB buffers — serve from cache
    if (
      typeof WebAssembly !== "undefined" &&
      !(WebAssembly.Module as any).__nodepodPatched
    ) {
      const OrigModule = WebAssembly.Module;
      const PatchedModule = function WebAssemblyModule(
        this: any,
        bytes: BufferSource,
      ) {
        const cached = getCachedModule(bytes);
        if (cached) {
          const clone = cloneCachedModule(cached);
          if (clone) return clone;
        }
        try {
          const compiled = new OrigModule(bytes);
          registerCompiledModule(
            new Uint8Array(bytes instanceof ArrayBuffer ? bytes : bytes.buffer,
              bytes instanceof ArrayBuffer ? 0 : bytes.byteOffset, bytes.byteLength),
            compiled,
          );
          return compiled;
        } catch (e: any) {
          if (
            e &&
            (e.message?.includes("disallowed on the main thread") ||
              e.message?.includes("buffer size is larger than"))
          ) {
            const cached2 = getCachedModule(bytes);
            if (cached2) {
              const clone = cloneCachedModule(cached2);
              if (clone) return clone;
            }
            const compilePromise = compileWasmInWorker(
              bytes instanceof ArrayBuffer
                ? new Uint8Array(bytes)
                : (bytes as Uint8Array),
            );
            (globalThis as any).__wasmCompilePromise = compilePromise;
          }
          throw e;
        }
      } as any;
      PatchedModule.prototype = OrigModule.prototype;
      PatchedModule.__nodepodPatched = true;
      PatchedModule.imports = OrigModule.imports?.bind(OrigModule);
      PatchedModule.exports = OrigModule.exports?.bind(OrigModule);
      PatchedModule.customSections =
        OrigModule.customSections?.bind(OrigModule);
      (globalThis as any).WebAssembly.Module = PatchedModule;
    }

    // timers need .ref/.unref to match node's API and have to register
    // Handles so the loop knows about pending work. delegate to the
    // node:timers polyfill, it wires everything through getRegistry().
    // setImmediate uses the MessageChannel check-phase queue (not setTimeout(0)).
    if (!(globalThis.setTimeout as any).__nodepodPatched) {
      (globalThis as any).setTimeout = Object.assign(timersPolyfill.setTimeout, {
        __nodepodPatched: true,
      });
      (globalThis as any).setInterval = Object.assign(
        timersPolyfill.setInterval,
        { __nodepodPatched: true },
      );
      (globalThis as any).clearTimeout = timersPolyfill.clearTimeout;
      (globalThis as any).clearInterval = timersPolyfill.clearInterval;
      (globalThis as any).setImmediate = Object.assign(
        timersPolyfill.setImmediate,
        { __nodepodPatched: true },
      );
      (globalThis as any).clearImmediate = timersPolyfill.clearImmediate;
    } else if (!(globalThis.setImmediate as any)?.__nodepodPatched) {
      (globalThis as any).setImmediate = Object.assign(
        timersPolyfill.setImmediate,
        { __nodepodPatched: true },
      );
      (globalThis as any).clearImmediate = timersPolyfill.clearImmediate;
    }

    this.patchStackTraceApi();
    this.patchTextDecoder();
  }

  private patchTextDecoder(): void {
    const Original = globalThis.TextDecoder;

    class ExtendedDecoder {
      private enc: string;
      private inner: TextDecoder | null = null;
      private utf8 = false;
      // the inner decoder may hold a partial character from a stream call
      private streaming = false;

      constructor(encoding: string = "utf-8", options?: TextDecoderOptions) {
        this.enc = encoding.toLowerCase();
        const textEncodings = [
          "utf-8",
          "utf8",
          "utf-16le",
          "utf-16be",
          "utf-16",
          "ascii",
          "iso-8859-1",
          "latin1",
          "windows-1252",
        ];
        if (textEncodings.includes(this.enc)) {
          try {
            this.inner = new Original(encoding, options);
          } catch {
            this.inner = new Original("utf-8", options);
          }
          this.utf8 = this.inner.encoding === "utf-8";
        }
      }

      // make a BufferSource safe for native TextDecoder — it throws on SharedArrayBuffer-backed views, which threaded WASM modules (wasm32-wasip1-threads, emnapi, rayon, tokio) emit all the time
      // copies into a regular ArrayBuffer when needed, transparent to callers
      private static normalizeInput(input: BufferSource): BufferSource {
        if (typeof SharedArrayBuffer === "undefined") return input;
        if (input instanceof ArrayBuffer) return input;
        if (input instanceof SharedArrayBuffer) {
          const copy = new Uint8Array(input.byteLength);
          copy.set(new Uint8Array(input));
          return copy;
        }
        const view = input as ArrayBufferView;
        if (view.buffer instanceof SharedArrayBuffer) {
          const src = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
          const copy = new Uint8Array(view.byteLength);
          copy.set(src);
          return copy;
        }
        return input;
      }

      decode(input?: BufferSource, options?: TextDecodeOptions): string {
        const stream = !!options?.stream;
        if (this.utf8 && !this.streaming && !stream && input instanceof Uint8Array) {
          const short = decodeShortAscii(input);
          if (short !== null) return short;
        }
        if (!input) {
          this.streaming = false;
          if (this.inner) return this.inner.decode(undefined, options);
          return "";
        }
        const safe = ExtendedDecoder.normalizeInput(input);
        if (this.inner) {
          this.streaming = stream;
          return this.inner.decode(safe, options);
        }
        const safeView = safe as ArrayBufferView | ArrayBuffer;
        const bytes =
          safeView instanceof ArrayBuffer
            ? new Uint8Array(safeView)
            : new Uint8Array(
                (safeView as ArrayBufferView).buffer,
                (safeView as ArrayBufferView).byteOffset,
                (safeView as ArrayBufferView).byteLength,
              );

        if (this.enc === "base64") return bytesToBase64(bytes);
        if (this.enc === "base64url")
          return bytesToBase64(bytes)
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=/g, "");
        if (this.enc === "hex") return bytesToHex(bytes);
        return new Original("utf-8").decode(safe, options);
      }

      get encoding(): string {
        return this.inner?.encoding ?? this.enc;
      }
      get [Symbol.toStringTag](): string {
        return "TextDecoder";
      }
      get fatal(): boolean {
        return this.inner?.fatal ?? false;
      }
      get ignoreBOM(): boolean {
        return this.inner?.ignoreBOM ?? false;
      }
    }

    globalThis.TextDecoder = withName("TextDecoder", ExtendedDecoder) as unknown as typeof TextDecoder;
  }

  // Override even in Chrome — eval produces stack frames the native V8 API can't map to VFS paths
  private patchStackTraceApi(): void {
    if ((Error as any).stackTraceLimit === undefined)
      (Error as any).stackTraceLimit = 10;

    function parseFrames(stack: string) {
      if (!stack) return [];
      const frames: Array<{
        fn: string;
        file: string;
        line: number;
        col: number;
      }> = [];
      for (const raw of stack.split("\n")) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (/^\w*Error\b/.test(trimmed) && !trimmed.startsWith("at ")) continue;

        const safari = trimmed.match(/^(.*)@(.*?):(\d+):(\d+)$/);
        if (safari) {
          frames.push({
            fn: safari[1] || "",
            file: safari[2],
            line: +safari[3],
            col: +safari[4],
          });
          continue;
        }

        const chrome = trimmed.match(
          /^at\s+(?:(.+?)\s+\()?(.*?):(\d+):(\d+)\)?$/,
        );
        if (chrome) {
          frames.push({
            fn: chrome[1] || "",
            file: chrome[2],
            line: +chrome[3],
            col: +chrome[4],
          });
          continue;
        }

        const chromePlain = trimmed.match(/^at\s+(?:(.+?)\s+\()?(.*?)\)?$/);
        if (chromePlain) {
          frames.push({
            fn: chromePlain[1] || "",
            file: chromePlain[2] || "<anonymous>",
            line: 0,
            col: 0,
          });
        }
      }
      return frames;
    }

    function makeCallSite(f: {
      fn: string;
      file: string;
      line: number;
      col: number;
    }) {
      return {
        getFileName: () => f.file || null,
        getLineNumber: () => f.line || null,
        getColumnNumber: () => f.col || null,
        getFunctionName: () => f.fn || null,
        getMethodName: () => f.fn || null,
        getTypeName: () => null,
        getThis: () => undefined,
        getFunction: () => undefined,
        getEvalOrigin: () => undefined,
        isNative: () => false,
        isConstructor: () => false,
        isToplevel: () => !f.fn,
        isEval: () => false,
        toString: () =>
          f.fn
            ? `${f.fn} (${f.file}:${f.line}:${f.col})`
            : `${f.file}:${f.line}:${f.col}`,
      };
    }

    function buildSites(stack: string, ctorOpt?: Function) {
      const frames = parseFrames(stack);
      let start = 0;
      if (ctorOpt?.name) {
        for (let i = 0; i < frames.length; i++) {
          if (frames[i].fn === ctorOpt.name) {
            start = i + 1;
            break;
          }
        }
      }
      return frames.slice(start).map(makeCallSite);
    }

    const sym = Symbol("rawStack");

    const nativeCapture = (Error as any).captureStackTrace;

    Object.defineProperty(Error.prototype, "stack", {
      get() {
        const raw = (this as any)[sym];
        if (
          typeof raw === "string" &&
          typeof (Error as any).prepareStackTrace === "function"
        ) {
          try {
            const sites = buildSites(raw);
            if (sites.length > 0) {
              return (Error as any).prepareStackTrace(this, sites);
            }
          } catch {
            return raw;
          }
        }
        return raw;
      },
      set(val: any) {
        (this as any)[sym] = val;
      },
      configurable: true,
      enumerable: false,
    });

    const setStack = (target: object, value: unknown) =>
      Object.defineProperty(target, "stack", {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      });

    // The stack as text, whatever prepareStackTrace is set.
    function captureText(target: any, above: Function): string {
      const prepare = (Error as any).prepareStackTrace;
      (Error as any).prepareStackTrace = undefined;
      try {
        if (nativeCapture) nativeCapture(target, above);
        else setStack(target, new Error().stack);
        // read here: V8 formats it, with prepareStackTrace, when first read
        return target.stack || "";
      } finally {
        (Error as any).prepareStackTrace = prepare;
      }
    }

    (Error as any).captureStackTrace = function captureStackTrace(
      target: any,
      ctorOpt?: Function,
    ) {
      // the first frame is the caller's, or that of the caller of ctorOpt
      const above = typeof ctorOpt === "function" ? ctorOpt : captureStackTrace;
      const prepare = (Error as any).prepareStackTrace;
      if (typeof prepare === "function") {
        try {
          const sites = buildSites(captureText({}, above), nativeCapture ? undefined : above);
          setStack(target, prepare(target, sites));
          return;
        } catch {
          /* leave it as text */
        }
      }
      // on the target itself: its name and message start the stack
      captureText(target, above);
    };
  }

  execute(
    code: string,
    filename: string = "/index.js",
  ): { exports: unknown; module: ModuleRecord } {
    const dir = pathPolyfill.dirname(filename);
    // Only write when the content differs to avoid triggering file watchers
    // (e.g. nodemon/chokidar) with a no-op write that causes restart loops.
    try {
      const existing = this.vol.readFileSync(filename, "utf8");
      if (existing !== code) this.vol.writeFileSync(filename, code);
    } catch {
      this.vol.writeFileSync(filename, code);
    }

    const mod: ModuleRecord = {
      id: filename,
      filename,
      exports: {},
      loaded: false,
      children: [],
      paths: [],
      parent: null,
    };
    this.moduleRegistry[filename] = mod;

    const consoleProxy = consoleOf(this.proc, this.opts.onConsole);

    let processed = blankShebang(code);
    if (isTypeScriptFile(filename)) {
      processed = stripTypeScript(processed, filename);
    }
    const moduleExportName = pickModuleExportName(processed);
    let fileHasTLA = false;
    if (filename.endsWith(".cjs")) {
      try {
        const cjsAst = acorn.parse(processed, {
          ecmaVersion: "latest",
          sourceType: "script",
          allowImportExportEverywhere: true,
        });
        const cjsPatches: Array<[number, number, string]> = [];
        const walkCjs = (node: any) => {
          if (!node || typeof node !== "object") return;
          if (Array.isArray(node)) {
            for (const c of node) walkCjs(c);
            return;
          }
          if (typeof node.type !== "string") return;
          if (node.type === "ImportExpression") {
            cjsPatches.push([node.start, node.start + 6, "__asyncLoad"]);
          }
          if (
            node.type === "MetaProperty" &&
            node.meta?.name === "import" &&
            node.property?.name === "meta"
          ) {
            cjsPatches.push([node.start, node.end, "import_meta"]);
          }
          for (const key of Object.keys(node)) {
            if (key === "type" || key === "start" || key === "end") continue;
            const val = node[key];
            if (val && typeof val === "object") walkCjs(val);
          }
        };
        walkCjs(cjsAst);
        if (cjsPatches.length > 0) {
          cjsPatches.sort((a, b) => b[0] - a[0]);
          for (const [start, end, replacement] of cjsPatches) {
            processed =
              processed.slice(0, start) + replacement + processed.slice(end);
          }
        }
      } catch {
        /* can't parse */
      }
    } else {
      const converted = convertModuleSyntaxDetailed(
        processed,
        filename,
        moduleExportName,
      );
      processed = converted.code;
      fileHasTLA = converted.hasTLA;
    }

    const isCjs = filename.endsWith(".cjs");
    if (!isCjs) processed = stripTopLevelAwait(processed);

    const resolver = buildResolver(
      this.vol,
      this.fsBridge,
      this.proc,
      dir,
      this.moduleRegistry,
      this.opts,
      this.transformCache,
      fileHasTLA,
    );
    resolver._ownerRecord = mod;
    markResolverMain(resolver, mod);

    try {
      const wrapper = buildModuleWrapper(processed, filename, { moduleExportName });

      const asyncLoader = makeDynamicLoader(resolver);
      let fn;
      try {
        fn = (0, eval)(wrapper);
      } catch (syntaxErr) {
        throw syntaxErr;
      }

      if (isEsModule(processed, filename)) startNamespace(mod);
      fn(
        mod.exports,
        resolver,
        mod,
        filename,
        dir,
        this.proc,
        consoleProxy,
        importMetaForModule(resolver, filename, dir),
        asyncLoader,
        syncAwait,
        syncAwaitFn,
        SyncPromiseClass,
      )();

      mod.loaded = true;
      settleLiveImports(mod);
    } catch (err) {
      delete this.moduleRegistry[filename];
      throw err;
    }

    return { exports: mod.exports, module: mod };
  }

  executeSync = this.execute;

  async executeAsync(
    code: string,
    filename: string = "/index.js",
  ): Promise<ExecutionOutcome> {
    return Promise.resolve(this.execute(code, filename));
  }

  runFile(filename: string): { exports: unknown; module: ModuleRecord } {
    const source = this.vol.readFileSync(filename, "utf8");
    return this.execute(source, filename);
  }

  runFileSync = this.runFile;

  // Wraps in async IIFE when TLA is detected, falls back to sync otherwise
  //
  // `resolveDir` overrides the directory used for relative require/import
  // resolution, __dirname and import.meta (default: the file's directory),
  // `sourceName` the name the file has in stack traces.
  async runFileTLA(
    filename: string,
    opts?: RunFileOptions,
  ): Promise<{ exports: unknown; module: ModuleRecord }> {
    let retries = 0;
    while (true) {
      try {
        return await this.runFileTLAOnce(filename, opts);
      } catch (err) {
        if (!(err instanceof AsyncModuleInitializationRequired) || retries++ >= 1) {
          throw err;
        }
        // Await the actual initialization failure instead of returning an
        // unready polyfill or hiding the original CDN/import error.
        await err.ready;
        this.clearCache();
      }
    }
  }

  private async runFileTLAOnce(
    filename: string,
    opts?: RunFileOptions,
  ): Promise<{ exports: unknown; module: ModuleRecord }> {
    const source = this.vol.readFileSync(filename, "utf8");
    // `node -e` scripts live outside the project tree but must resolve
    // relative specifiers from the cwd, exactly like node's [eval] module.
    const dir = opts?.resolveDir ?? pathPolyfill.dirname(filename);
    // No need to write — source was just read from the same volume.
    // Writing it back triggers file watchers (nodemon restart loops).

    const mod: ModuleRecord = {
      id: filename,
      filename,
      exports: {},
      loaded: false,
      children: [],
      paths: [],
      parent: null,
    };
    this.moduleRegistry[filename] = mod;

    const consoleProxy = consoleOf(this.proc, this.opts.onConsole);

    let processed = blankShebang(source as string);
    if (isTypeScriptFile(filename)) {
      processed = stripTypeScript(processed, filename);
    }
    const moduleExportName = pickModuleExportName(processed);
    let tla = false;
    if (filename.endsWith(".cjs")) {
      // Lexer positions skip string literals: the regex would also rewrite
      // `new Function("m", "return import(m)")` (prettier's bin), leaving a
      // body that calls an __asyncLoad the scoped Function never binds.
      const lexed =
        processed.length <= LEXER_MAX_CHARS ? lexModule(processed) : null;
      if (lexed) {
        processed = patchDynamicImports(processed, lexed);
      } else {
        processed = rewriteDynamicImportsRegex(processed);
        processed = replaceImportMetaOutsideLiterals(processed, () => "import_meta");
      }
    } else {
      const converted = convertModuleSyntaxDetailed(
        processed,
        filename,
        moduleExportName,
      );
      processed = converted.code;
      tla = converted.hasTLA;
    }
    const tlaStripped = stripTopLevelAwait(processed);

    // Don't propagate deAsyncImports from entry — it uses native await (async IIFE),
    // so deps don't need de-async, and its imports wait for modules with
    // top-level await (asyncImports), which evaluate natively.
    const resolver = buildResolver(
      this.vol,
      this.fsBridge,
      this.proc,
      dir,
      this.moduleRegistry,
      this.opts,
      this.transformCache,
      false,
      true,
    );
    resolver._ownerRecord = mod;
    markResolverMain(resolver, mod);

    // an import of a module evaluating asynchronously (top-level await in
    // its graph) is waited for, see runModuleBody
    try {
      if (!tla) processed = tlaStripped;
      const wrapper = buildModuleWrapper(processed, opts?.sourceName ?? filename, {
        async: tla,
        moduleExportName,
      });
      const asyncLoader = makeDynamicLoader(resolver);
      const fn = (0, eval)(wrapper);
      if (isEsModule(processed, filename)) startNamespace(mod);
      const evaluating = runModuleBody(
        () =>
          fn(
            mod.exports,
            resolver,
            mod,
            filename,
            dir,
            this.proc,
            consoleProxy,
            importMetaForModule(resolver, filename, dir),
            asyncLoader,
            syncAwait,
            syncAwaitFn,
            SyncPromiseClass,
          )(),
        tla,
        () => resolver.preloadImports(staticImportsOf(processed, moduleExportName)),
      );
      if (evaluating) await evaluating;
      mod.loaded = true;
      settleLiveImports(mod);
    } catch (err) {
      delete this.moduleRegistry[filename];
      throw err;
    }
    return { exports: mod.exports, module: mod };
  }

  async runFileAsync(filename: string): Promise<ExecutionOutcome> {
    return Promise.resolve(this.runFile(filename));
  }

  clearCache(): void {
    for (const k of Object.keys(this.moduleRegistry))
      delete this.moduleRegistry[k];
    // Also clear shared resolver/manifest caches
    (this.moduleRegistry as any).__resolveCache?.clear();
    (this.moduleRegistry as any).__manifestCache?.clear();
    delete (this.moduleRegistry as any).__pkgIdentityMap;
    delete (this.moduleRegistry as any).__pkgDepViews;
    delete (this.moduleRegistry as any).__mainModule;
    this.transformCache.clear();
  }

  /** Evict one node_modules entry when module cache exceeds soft limit. */
  private _trimModuleCache(): void {
    const limit = this.opts.handler?.options.moduleSoftCacheSize ?? 512;
    const keys = Object.keys(this.moduleRegistry);
    if (keys.length < limit) return;
    for (const k of keys) {
      if (k.includes("/node_modules/")) {
        delete this.moduleRegistry[k];
        return; // One eviction per call — amortized O(1)
      }
    }
  }

  getVolume(): MemoryVolume {
    return this.vol;
  }
  getProcess(): ProcessObject {
    return this.proc;
  }

  createREPL(): { eval: (code: string) => unknown } {
    const resolver = buildResolver(
      this.vol,
      this.fsBridge,
      this.proc,
      "/",
      this.moduleRegistry,
      this.opts,
      this.transformCache,
    );
    const consoleProxy = consoleOf(this.proc, this.opts.onConsole);
    const proc = this.proc;
    const buf = bufferPolyfill.Buffer;

    const GenFn = Object.getPrototypeOf(function* () {}).constructor;
    const gen = new GenFn(
      "require",
      "console",
      "process",
      "Buffer",
      `var __code, __result;
while (true) {
  __code = yield;
  try {
    __result = eval(__code);
    yield { value: __result, error: null };
  } catch (e) {
    yield { value: undefined, error: e };
  }
}`,
    )(resolver, consoleProxy, proc, buf);
    gen.next();

    return {
      eval(code: string): unknown {
        const normalized = code.replace(/^\s*(const|let)\s+/gm, "var ");
        const exprResult = gen.next("(" + normalized + ")").value as {
          value: unknown;
          error: unknown;
        };
        if (!exprResult.error) {
          gen.next();
          return exprResult.value;
        }
        gen.next();
        const stmtResult = gen.next(normalized).value as {
          value: unknown;
          error: unknown;
        };
        if (stmtResult.error) {
          gen.next();
          throw stmtResult.error;
        }
        gen.next();
        return stmtResult.value;
      },
    };
  }
}

export function executeCode(
  code: string,
  vol: MemoryVolume,
  opts?: EngineOptions,
): { exports: unknown; module: ModuleRecord } {
  const engine = new ScriptEngine(vol, opts);
  return engine.execute(code);
}

export type {
  IScriptEngine,
  ExecutionOutcome,
  EngineConfig,
} from "./engine-types.js";
export default ScriptEngine;
