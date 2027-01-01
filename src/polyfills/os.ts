// OS polyfill returning plausible Linux-like values

import { ERRNO } from "../constants/errno.js";
import { DLOPEN, PRIORITIES, SIGNALS } from "../constants/system.js";
import { MOCK_OS, MOCK_IDS, MOCK_CPU, MOCK_MEMORY, MOCK_LOADAVG } from "../constants/config.js";

export function hostname(): string {
  return MOCK_OS.HOSTNAME;
}

export function platform(): string {
  return MOCK_OS.PLATFORM;
}

export function arch(): string {
  return MOCK_OS.ARCH;
}

export function type(): string {
  return MOCK_OS.TYPE;
}

export function release(): string {
  return MOCK_OS.RELEASE;
}

export function version(): string {
  return MOCK_OS.VERSION;
}

export function machine(): string {
  return MOCK_OS.MACHINE;
}

export function tmpdir(): string {
  return MOCK_OS.TMPDIR;
}

export function homedir(): string {
  return MOCK_OS.HOMEDIR;
}

interface CpuEntry {
  model: string;
  speed: number;
  times: { user: number; nice: number; sys: number; idle: number; irq: number };
}

export function cpus(): CpuEntry[] {
  const template: CpuEntry = {
    model: MOCK_CPU.MODEL,
    speed: MOCK_CPU.SPEED,
    times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 },
  };
  return Array.from({ length: MOCK_CPU.COUNT }, () => ({ ...template }));
}

/** Node 18.14+ / 19+ — Metro and others use this for worker fan-out. */
export function availableParallelism(): number {
  return Math.max(1, MOCK_CPU.COUNT);
}

export function totalmem(): number {
  return MOCK_MEMORY.TOTAL;
}

export function freemem(): number {
  return MOCK_MEMORY.FREE;
}

export function uptime(): number {
  return Math.floor(performance.now() / 1000);
}

export function loadavg(): [number, number, number] {
  return [...MOCK_LOADAVG];
}

interface NetIface {
  address: string;
  netmask: string;
  family: string;
  mac: string;
  internal: boolean;
  cidr: string;
}

export function networkInterfaces(): Record<string, NetIface[]> {
  return {
    lo: [
      {
        address: '127.0.0.1',
        netmask: '255.0.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: true,
        cidr: '127.0.0.1/8',
      },
    ],
  };
}

export function userInfo(): {
  username: string;
  uid: number;
  gid: number;
  shell: string;
  homedir: string;
} {
  return {
    username: MOCK_OS.USERNAME,
    uid: MOCK_IDS.UID,
    gid: MOCK_IDS.GID,
    shell: MOCK_OS.SHELL,
    homedir: MOCK_OS.HOMEDIR,
  };
}

export function endianness(): 'BE' | 'LE' {
  return MOCK_OS.ENDIANNESS;
}

export function getPriority(_pid?: number): number {
  return 0;
}

export function setPriority(_pidOrPriority: number, _priority?: number): void {
  // no-op in browser
}

export const EOL = '\n';

export const devNull = '/dev/null';

export const constants = {
  UV_UDP_REUSEADDR: 4,
  dlopen: DLOPEN,
  errno: ERRNO,
  signals: SIGNALS,
  priority: PRIORITIES,
};

export default {
  hostname,
  platform,
  arch,
  type,
  release,
  version,
  machine,
  tmpdir,
  homedir,
  cpus,
  availableParallelism,
  totalmem,
  freemem,
  uptime,
  loadavg,
  networkInterfaces,
  userInfo,
  endianness,
  getPriority,
  setPriority,
  EOL,
  devNull,
  constants,
};
