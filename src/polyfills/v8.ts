// node:v8. Reading and writing values works as in Node. What is known of the
// heap is what Chrome tells; snapshots and coverage a browser can't make.

import { MOCK_MEMORY } from "../constants/config.js";
import { nodeError, requireString } from "../helpers/argument-errors.js";
import {
  DefaultDeserializer,
  DefaultSerializer,
  Deserializer,
  Serializer,
  deserialize,
  serialize,
} from "../helpers/value-serializer.js";

export { DefaultDeserializer, DefaultSerializer, Deserializer, Serializer, deserialize, serialize };

interface ChromeMemory {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

// (Node's own limit on a machine with enough memory)
const HEAP_LIMIT = 4_345_298_944;

function heap(): { used: number; total: number; limit: number } {
  const memory = (globalThis.performance as { memory?: ChromeMemory } | undefined)?.memory;
  return {
    used: memory?.usedJSHeapSize || MOCK_MEMORY.HEAP_USED,
    total: memory?.totalJSHeapSize || MOCK_MEMORY.HEAP_TOTAL,
    limit: memory?.jsHeapSizeLimit || HEAP_LIMIT,
  };
}

export function getHeapStatistics() {
  const { used, total, limit } = heap();
  return {
    total_heap_size: total,
    total_heap_size_executable: 0,
    total_physical_size: total,
    total_available_size: limit - used,
    used_heap_size: used,
    heap_size_limit: limit,
    malloced_memory: 0,
    peak_malloced_memory: 0,
    does_zap_garbage: 0,
    number_of_native_contexts: 1,
    number_of_detached_contexts: 0,
    total_global_handles_size: 0,
    used_global_handles_size: 0,
    external_memory: 0,
  };
}

const HEAP_SPACES = [
  "read_only_space", "new_space", "old_space", "code_space", "shared_space", "trusted_space", "new_large_object_space",
  "large_object_space", "code_large_object_space", "shared_large_object_space", "trusted_large_object_space",
];

/** The heap as one: how it's divided isn't known. */
export function getHeapSpaceStatistics() {
  const { used, total } = heap();
  return HEAP_SPACES.map((space_name) => {
    const isOld = space_name === "old_space";
    return {
      space_name,
      space_size: isOld ? total : 0,
      space_used_size: isOld ? used : 0,
      space_available_size: isOld ? total - used : 0,
      physical_space_size: isOld ? total : 0,
    };
  });
}

export function getHeapCodeStatistics() {
  return {
    code_and_metadata_size: 0,
    bytecode_and_metadata_size: 0,
    external_script_source_size: 0,
    cpu_profiler_metadata_size: 0,
  };
}

export function getHeapSnapshot(): null { return null; }
export function writeHeapSnapshot(): string { return ""; }

/** Takes the flags, which change nothing. */
export function setFlagsFromString(flags: string): void {
  requireString(flags, "flags");
}
export function takeCoverage(): void {}
export function stopCoverage(): void {}

/** A number for the version of V8: that of Node 22. */
export function cachedDataVersionTag(): number {
  return 2596627580;
}

/** Whether the text has only characters of Latin-1, which V8 keeps in one byte each. */
export function isStringOneByteRepresentation(content: string): boolean {
  requireString(content, "content");
  return !/[^\0-\xff]/.test(content);
}

// As in a Node that isn't building a snapshot, which it only does when asked to.
const notBuilding = (): never => {
  throw nodeError(Error, "ERR_NOT_BUILDING_SNAPSHOT", "Operation cannot be invoked when not building startup snapshot");
};
export const startupSnapshot = {
  addDeserializeCallback: notBuilding,
  addSerializeCallback: notBuilding,
  setDeserializeMainFunction: notBuilding,
  isBuildingSnapshot: (): boolean => false,
};

export default {
  cachedDataVersionTag,
  getHeapSnapshot,
  getHeapStatistics,
  getHeapSpaceStatistics,
  getHeapCodeStatistics,
  setFlagsFromString,
  Serializer,
  Deserializer,
  DefaultSerializer,
  DefaultDeserializer,
  deserialize,
  takeCoverage,
  stopCoverage,
  serialize,
  writeHeapSnapshot,
  startupSnapshot,
  isStringOneByteRepresentation,
};
