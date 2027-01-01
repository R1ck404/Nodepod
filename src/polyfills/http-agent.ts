// http.Agent and https.Agent. Node's keep the connections to use them again;
// here the browser does that, so what is left is what a program can ask of one.

import { nodeError, requireNumber } from "../helpers/argument-errors.js";
import { withName } from "../helpers/class-names.js";
import { EventEmitter } from "./events.js";
import { TcpSocket } from "./net.js";

export interface AgentConfig {
  keepAlive?: boolean;
  keepAliveMsecs?: number;
  maxSockets?: number;
  maxTotalSockets?: number;
  agentKeepAliveTimeoutBuffer?: number;
  maxFreeSockets?: number;
  scheduling?: "fifo" | "lifo";
  timeout?: number;
  protocol?: string;
  defaultPort?: number;
}

type NameOptions = { host?: string; port?: number | string; localAddress?: string; family?: number; socketPath?: string };

export interface Agent extends EventEmitter {
  defaultPort: number;
  protocol: string;
  keepAlive: boolean;
  keepAliveMsecs: number;
  maxSockets: number;
  maxFreeSockets: number;
  maxTotalSockets: number;
  totalSocketCount: number;
  scheduling: "fifo" | "lifo";
  sockets: Record<string, TcpSocket[]>;
  freeSockets: Record<string, TcpSocket[]>;
  requests: Record<string, unknown[]>;
  options: AgentConfig;
  createConnection(cfg: Record<string, unknown>, done?: (err: Error | null, sock: TcpSocket) => void): TcpSocket;
  getName(options?: NameOptions): string;
  addRequest(request: unknown, options: Record<string, unknown>): void;
  destroy(): void;
}

export interface AgentConstructor {
  new (cfg?: AgentConfig): Agent;
  (this: any, cfg?: AgentConfig): void;
  prototype: any;
  defaultMaxSockets: number;
}

const byName = (): Record<string, any> => Object.create(null);

export const Agent = function Agent(this: any, cfg?: AgentConfig) {
  if (!(this instanceof (Agent as any))) return new (Agent as any)(cfg);
  EventEmitter.call(this);

  const options = Object.assign(Object.create(null), cfg);
  this.options = options;
  this.defaultPort = options.defaultPort || 80;
  this.protocol = options.protocol || "http:";
  if (options.noDelay === undefined) options.noDelay = true;
  options.path = null;
  this.requests = byName();
  this.sockets = byName();
  this.freeSockets = byName();
  this.keepAliveMsecs = options.keepAliveMsecs || 1000;
  this.keepAlive = options.keepAlive || false;
  this.maxSockets = options.maxSockets || (Agent as AgentConstructor).defaultMaxSockets;
  this.maxFreeSockets = options.maxFreeSockets || 256;
  this.scheduling = options.scheduling || "lifo";
  const buffer = options.agentKeepAliveTimeoutBuffer;
  this.agentKeepAliveTimeoutBuffer = typeof buffer === "number" && buffer >= 0 && Number.isFinite(buffer) ? buffer : 1000;
  this.totalSocketCount = 0;
  if (this.scheduling !== "fifo" && this.scheduling !== "lifo") {
    throw nodeError(TypeError, "ERR_INVALID_ARG_VALUE", `The argument 'scheduling' must be one of: 'fifo', 'lifo'. Received '${this.scheduling}'`);
  }
  if (options.maxTotalSockets !== undefined) requireNumber(options.maxTotalSockets, "maxTotalSockets", 1);
  this.maxTotalSockets = options.maxTotalSockets ?? Infinity;
} as unknown as AgentConstructor;

Object.setPrototypeOf(Agent.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Agent, EventEmitter);
Agent.defaultMaxSockets = Infinity;

Agent.prototype.createConnection = function createConnection(
  _cfg: Record<string, unknown>,
  done?: (err: Error | null, sock: TcpSocket) => void,
): TcpSocket {
  const sock = new TcpSocket();
  if (done) done(null, sock);
  return sock;
};

Agent.prototype.getName = function getName(options: NameOptions = {}): string {
  let name = `${options.host || "localhost"}:${options.port || ""}:${options.localAddress || ""}`;
  if (options.family === 4 || options.family === 6) name += `:${options.family}`;
  if (options.socketPath) name += `:${options.socketPath}`;
  return name;
};

Agent.prototype.addRequest = function addRequest(): void {};

Agent.prototype.destroy = function destroy(): void {
  this.sockets = byName();
  this.freeSockets = byName();
  this.requests = byName();
};

/** https.Agent */
export const SecureAgent = withName("Agent", function (this: any, cfg?: AgentConfig) {
  if (!(this instanceof (SecureAgent as any))) return new (SecureAgent as any)(cfg);
  Agent.call(this, { defaultPort: 443, protocol: "https:", ...cfg });
} as unknown as AgentConstructor);

Object.setPrototypeOf(SecureAgent.prototype, Agent.prototype);
Object.setPrototypeOf(SecureAgent, Agent);

// what a connection can't differ in to be used again
const OF_TLS = [
  "ca", "cert", "clientCertEngine", "ciphers", "key", "pfx", "rejectUnauthorized", "servername", "minVersion", "maxVersion",
  "secureProtocol", "crl", "honorCipherOrder", "ecdhCurve", "dhparam", "secureOptions", "sessionIdContext", "sigalgs",
  "privateKeyIdentifier", "privateKeyEngine",
] as const;

SecureAgent.prototype.getName = function getName(options: NameOptions & Record<string, any> = {}): string {
  let name = Agent.prototype.getName.call(this, options);
  for (const key of OF_TLS) {
    let value = options[key];
    // (these three also count when they are off)
    if (!value && (value === undefined || !["rejectUnauthorized", "honorCipherOrder", "secureOptions"].includes(key))) value = "";
    else if (key === "servername" && value === options.host) value = "";
    else if (key === "sigalgs") value = JSON.stringify(value);
    name += `:${value}`;
  }
  return name;
};

export const globalAgent = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });
export const secureGlobalAgent = new SecureAgent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });
