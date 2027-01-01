// The HTTP servers that listen in this worker, by port, and the way to those of other processes.

import type { Buffer } from "../polyfills/buffer.js";
import type { CompletedResponse, Server, ServerResponse } from "../polyfills/http.js";

/**
 * Hears what a server answers, a moment after it was sent and in that order.
 * `body` returns false when it has enough for now: then drained() is awaited.
 */
export interface Receiver {
  head(response: ServerResponse): void;
  information?(status: number, message: string, lines: string[]): void;
  body(bytes: Uint8Array): boolean | void;
  end(trailers: string[]): void;
  /** The connection was closed before the end. */
  fail(): void;
}

/** What is left to do for a request once a server has it. */
export interface Exchange {
  /** There is room for more of the body. */
  drained(): void;
  /** Nobody waits for the answer any more. */
  cancel(): void;
}

/** The method of a server that takes a request: (method, path, header lines, body, receiver, trailers). */
export const kServe = Symbol("kServe");

export type RegistryHook = (port: number, srv: Server) => void;

export type HttpClientBridge = (
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Buffer,
) => Promise<CompletedResponse>;

const servers = new Map<number, Server>();
const ownership = new Map<number, number>(); // port → pid
let onBind: RegistryHook | null = null;
let onUnbind: ((port: number) => void) | null = null;
let clientBridge: HttpClientBridge | null = null;

/** Register server on port. Returns false if port is already taken by another server. */
export function addServer(port: number, srv: Server, ownerPid?: number): boolean {
  // loop liveness is held by the inner net.TcpServer's TCPServerWrap handle.
  // this registry is just the port -> Server map for internal routing.
  const existing = servers.get(port);
  if (existing && existing !== srv) return false;
  servers.set(port, srv);
  if (ownerPid !== undefined) ownership.set(port, ownerPid);
  if (onBind) onBind(port, srv);
  return true;
}

export function removeServer(port: number): void {
  servers.delete(port);
  ownership.delete(port);
  if (onUnbind) onUnbind(port);
}

export function getServer(port: number): Server | undefined {
  return servers.get(port);
}

export function getAllServers(): Map<number, Server> {
  return new Map(servers);
}

export function closeAllServers(): void {
  for (const [, srv] of servers) {
    try { srv.close(); } catch { /* best effort */ }
  }
  servers.clear();
  ownership.clear();
}

export function closeServersByPid(pid: number): void {
  for (const [port, ownerPid] of ownership) {
    if (ownerPid === pid) {
      const srv = servers.get(port);
      if (srv) {
        try { srv.close(); } catch { /* best effort */ }
      }
      servers.delete(port);
      ownership.delete(port);
    }
  }
}

export function getServerOwner(port: number): number | undefined {
  return ownership.get(port);
}

export function setServerListenCallback(fn: RegistryHook | null): void {
  onBind = fn;
}

export function setServerCloseCallback(fn: ((port: number) => void) | null): void {
  onUnbind = fn;
}

export function setHttpClientBridge(fn: HttpClientBridge | null): void {
  clientBridge = fn;
}

export function getHttpClientBridge(): HttpClientBridge | null {
  return clientBridge;
}

/** (with and without the brackets a URL puts around an IPv6 address) */
export function isLoopbackHostname(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"].includes(hostname);
}

/**
 * Deliver a request to the virtual server listening on a loopback port: the
 * one in this worker if it owns the port, otherwise the one another process
 * registered with the main thread. Resolves `null` when nothing listens
 * there (and no bridge exists), so callers can fall back to the network.
 * Used by the global fetch() patch so a pod command can talk to its own
 * dev server the way node's fetch reaches a local socket.
 */
export async function dispatchLocalRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<CompletedResponse | null> {
  const server = servers.get(port);
  if (server) return server.dispatchRequest(method, path, headers, body);
  if (!clientBridge) return null;
  try {
    return await clientBridge(port, method, path, headers, body);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ECONNREFUSED") return null;
    throw err;
  }
}
