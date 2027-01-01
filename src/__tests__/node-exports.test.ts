import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import * as childProcess from "../polyfills/child_process";
import { ScriptEngine, setChildProcessPolyfill } from "../script-engine";

// The names that the modules of Node 22.22 export, separated by spaces.
const NODE_EXPORTS: Record<string, string> = JSON.parse(
  readFileSync(new URL("./fixtures/node22-exports.json", import.meta.url), "utf8"),
);

// What isn't there, on purpose: programs look whether a function exists and
// then use it, so one that can't work is worse than none. (With a reason here,
// a name can be left out. Otherwise it has to work.)
const LEFT_OUT: Record<string, string> = {
  // needs the inside of V8 or of Node
  console: "context createTask profile profileEnd timeStamp",
  async_hooks: "asyncWrapProviders",
  inspector: "Network NetworkResources",
  "inspector/promises": "Network NetworkResources",
  process: "moduleLoadList threadCpuUsage execve assert domain",
  util: "setTraceSigInt transferableAbortController transferableAbortSignal",
  sys: "setTraceSigInt transferableAbortController transferableAbortSignal",
  v8: "GCProfiler getCppHeapStatistics promiseHooks queryObjects setHeapSnapshotNearHeapLimit",
  vm: "measureMemory",
  // needs real sockets
  http2: "performServerHandshake",
  tls: "createSecurePair getCACertificates setDefaultCACertificates",
  // experimental
  module: "getSourceMapsSupport register registerHooks setSourceMapsSupport",
  "node:test": "assert run snapshot",
  "node:test/reporters": "dot junit lcov spec tap",
  path: "matchesGlob",
  "path/posix": "matchesGlob",
  "path/win32": "matchesGlob",
  worker_threads: "postMessageToThread threadName",
  // no implementation yet
  crypto:
    "Certificate Cipher Cipheriv Decipher Decipheriv DiffieHellman DiffieHellmanGroup ECDH Sign Verify X509Certificate " +
    "createDiffieHellmanGroup diffieHellman fips generateKey generateKeyPair getCipherInfo privateDecrypt " +
    "privateEncrypt prng pseudoRandomBytes publicDecrypt publicEncrypt rng setEngine subtle",
};
// what only Windows has, and Zstandard
const LEFT_OUT_ANYWHERE = /^WSA|^SIGBREAK$|zstd/i;

describe("the modules of Node", () => {
  setChildProcessPolyfill(childProcess);

  it("have what Node 22 exports, except what is left out on purpose", async () => {
    const volume = new MemoryVolume();
    volume.writeFileSync("/app/names.json", JSON.stringify(NODE_EXPORTS));
    volume.writeFileSync(
      "/app/look.cjs",
      `const names = require("./names.json");
       for (const id in names) {
         let found;
         try { found = require(id); } catch { found = {}; }
         names[id] = names[id].split(" ").filter((name) => !(name in found));
       }
       module.exports = names;`,
    );
    const { exports } = await new ScriptEngine(volume, { cwd: "/app" }).runFileTLA("/app/look.cjs");
    const missing: Record<string, string> = {};
    for (const [id, names] of Object.entries(exports as Record<string, string[]>)) {
      const rest = names.filter((name) => !LEFT_OUT_ANYWHERE.test(name));
      if (rest.length > 0) missing[id] = rest.sort().join(" ");
    }
    const expected = Object.entries(LEFT_OUT).map(([id, names]) => [id, names.split(" ").sort().join(" ")]);
    expect(missing).toEqual(Object.fromEntries(expected));
  });
});
