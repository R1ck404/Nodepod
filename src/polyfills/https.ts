// Thin facade over http: requests go to https, with an agent of their own

import { SecureAgent as Agent, secureGlobalAgent as globalAgent, type AgentConfig } from "./http-agent.js";
import { secureRequest, type ConnectionOptions } from "./http-client.js";
import {
  ClientRequest,
  createServer,
  getAllServers,
  getServer,
  IncomingMessage,
  METHODS,
  Server,
  ServerResponse,
  setServerCloseCallback,
  setServerListenCallback,
  STATUS_CODES,
} from "./http.js";

export {
  Server,
  IncomingMessage,
  ServerResponse,
  ClientRequest,
  createServer,
  STATUS_CODES,
  METHODS,
  getServer,
  getAllServers,
  setServerListenCallback,
  setServerCloseCallback,
  Agent,
  globalAgent,
};

export type { ConnectionOptions, AgentConfig };

type OnResponse = (response: IncomingMessage) => void;

export function request(
  first: string | URL | ConnectionOptions,
  second?: ConnectionOptions | OnResponse,
  third?: OnResponse,
): ClientRequest {
  return secureRequest(first, second, third);
}

export function get(
  first: string | URL | ConnectionOptions,
  second?: ConnectionOptions | OnResponse,
  third?: OnResponse,
): ClientRequest {
  const made = request(first, second, third);
  made.end();
  return made;
}

export default {
  Server,
  IncomingMessage,
  ServerResponse,
  ClientRequest,
  createServer,
  request,
  get,
  STATUS_CODES,
  METHODS,
  getServer,
  getAllServers,
  setServerListenCallback,
  setServerCloseCallback,
  Agent,
  globalAgent,
};
