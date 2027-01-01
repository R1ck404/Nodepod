// stub - not available in browser

import { Buffer } from "./buffer.js";
import { EventEmitter } from "./events.js";
import { canonicalIP, TcpSocket } from "./net.js";
import { nodeError, requireInteger } from "../helpers/argument-errors.js";
import { withName } from "../helpers/class-names.js";
import { serverIdentityError, type PeerCertificate } from "../helpers/server-identity.js";

export interface TLSSocket extends EventEmitter {
  authorized: boolean;
  encrypted: boolean;
  getPeerCertificate(_detailed?: boolean): object;
  getCipher(): { name: string; version: string } | null;
  getProtocol(): string | null;
  setServername(_name: string): void;
  renegotiate(_opts: unknown, _cb: (err: Error | null) => void): boolean;
}

/** A socket over any other stream. (Packages get at this class through the handle of a TLSSocket.) */
const JSStreamSocket = withName("JSStreamSocket", class extends TcpSocket {
  constructor(readonly stream: any) {
    super();
    stream.on("data", (chunk: Buffer) => this._feedData(chunk));
    stream.on("end", () => this._feedEnd());
    stream.on("close", () => this.destroy());
    stream.on("error", (error: Error) => this.destroy(error));
  }
  _write(chunk: Buffer, encoding: string, callback: (error?: Error | null) => void): void {
    this.stream.write(chunk, encoding, callback);
  }
  _final(callback: () => void): void {
    this.stream.end(callback);
  }
});

export const TLSSocket = function TLSSocket(this: any, _sock?: any, _opts?: unknown) {
  if (!this) return;
  EventEmitter.call(this);
  if (typeof _sock?.pipe === "function" && !(_sock instanceof TcpSocket)) {
    this._handle = { _parentWrap: new JSStreamSocket(_sock) };
  }
  this.authorized = false;
  this.encrypted = true;
} as unknown as { new(_sock?: unknown, _opts?: unknown): TLSSocket; prototype: any };

Object.setPrototypeOf(TLSSocket.prototype, EventEmitter.prototype);

TLSSocket.prototype.getPeerCertificate = function getPeerCertificate(_detailed?: boolean): object {
  return {};
};
TLSSocket.prototype.getCipher = function getCipher(): { name: string; version: string } | null {
  return null;
};
TLSSocket.prototype.getProtocol = function getProtocol(): string | null {
  return null;
};
TLSSocket.prototype.setServername = function setServername(_name: string): void {};
TLSSocket.prototype.renegotiate = function renegotiate(_opts: unknown, _cb: (err: Error | null) => void): boolean {
  return false;
};

export interface Server extends EventEmitter {
  listen(..._args: unknown[]): this;
  close(_cb?: (err?: Error) => void): this;
  address(): { port: number; family: string; address: string } | string | null;
  getTicketKeys(): Uint8Array;
  setTicketKeys(_keys: Uint8Array): void;
  setSecureContext(_opts: unknown): void;
}

export const Server = function Server(this: any, _opts?: unknown, _handler?: (sock: TLSSocket) => void) {
  if (!(this instanceof (Server as any))) return new (Server as any)(_opts, _handler);
  EventEmitter.call(this);
} as unknown as { new(_opts?: unknown, _handler?: (sock: TLSSocket) => void): Server; prototype: any };

Object.setPrototypeOf(Server.prototype, EventEmitter.prototype);

Server.prototype.listen = function listen(..._args: unknown[]) { return this; };
Server.prototype.close = function close(_cb?: (err?: Error) => void) { return this; };
Server.prototype.address = function address(): { port: number; family: string; address: string } | string | null {
  return null;
};
Server.prototype.getTicketKeys = function getTicketKeys(): Uint8Array {
  return new Uint8Array(0);
};
Server.prototype.setTicketKeys = function setTicketKeys(_keys: Uint8Array): void {};
Server.prototype.setSecureContext = function setSecureContext(_opts: unknown): void {};

export function createServer(
  _opts?: unknown,
  _handler?: (sock: TLSSocket) => void,
): Server {
  return new Server(_opts, _handler);
}

export function connect(_opts: unknown, _cb?: () => void): TLSSocket {
  const sock = new TLSSocket();
  if (_cb) setTimeout(_cb, 0);
  return sock;
}

export interface SecureContext {
  context: object;
}

const VERSIONS = ["TLSv1", "TLSv1.1", "TLSv1.2", "TLSv1.3"];

function checkVersion(which: string, version: unknown, secureProtocol: unknown): void {
  if (version === undefined || version === null) return;
  if (secureProtocol) {
    throw nodeError(
      TypeError,
      "ERR_TLS_PROTOCOL_VERSION_CONFLICT",
      `TLS protocol version ${JSON.stringify(version)} conflicts with secureProtocol ${JSON.stringify(secureProtocol)}`,
    );
  }
  if (!VERSIONS.includes(version as string)) {
    throw nodeError(
      TypeError,
      "ERR_TLS_INVALID_PROTOCOL_VERSION",
      `${JSON.stringify(version)} is not a valid ${which} TLS protocol version`,
    );
  }
}

export const SecureContext = function SecureContext(
  this: any,
  secureProtocol?: unknown,
  secureOptions?: unknown,
  minVersion?: unknown,
  maxVersion?: unknown,
) {
  if (!(this instanceof SecureContext)) {
    return new (SecureContext as any)(secureProtocol, secureOptions, minVersion, maxVersion);
  }
  checkVersion("minimum", minVersion, secureProtocol);
  checkVersion("maximum", maxVersion, secureProtocol);
  if (secureOptions) {
    requireInteger(secureOptions, "secureOptions", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  }
  // the browser makes its own connections, so there is nothing to keep here
  (this as SecureContext).context = {};
} as unknown as {
  new (secureProtocol?: unknown, secureOptions?: unknown, minVersion?: unknown, maxVersion?: unknown): SecureContext;
  prototype: any;
};
withName("SecureContext", SecureContext);

export function createSecureContext(options?: {
  secureProtocol?: unknown;
  secureOptions?: unknown;
  minVersion?: unknown;
  maxVersion?: unknown;
}): SecureContext {
  const { secureProtocol, secureOptions, minVersion, maxVersion } = options || {};
  return new SecureContext(secureProtocol, secureOptions, minVersion, maxVersion);
}

/** The error Node gives when a certificate isn't for this host. */
export function checkServerIdentity(hostname: string, cert: PeerCertificate): Error | undefined {
  return serverIdentityError(hostname, cert, canonicalIP);
}

/** Puts the protocols in `out.ALPNProtocols` as TLS sends them: each after its length. */
export function convertALPNProtocols(
  protocols: string[] | ArrayBufferView,
  out: { ALPNProtocols?: Uint8Array },
): void {
  if (Array.isArray(protocols)) {
    out.ALPNProtocols = Buffer.concat(
      protocols.flatMap((protocol, i) => {
        const name = Buffer.from(protocol);
        if (name.length > 255) {
          throw nodeError(
            RangeError,
            "ERR_OUT_OF_RANGE",
            `The byte length of the protocol at index ${i} exceeds the maximum length. It must be <= 255. Received ${name.length}`,
          );
        }
        return [Buffer.from([name.length]), name];
      }),
    );
  } else if (ArrayBuffer.isView(protocols)) {
    // a copy, so that changing the original has no effect
    out.ALPNProtocols = Buffer.from(
      new Uint8Array(protocols.buffer, protocols.byteOffset, protocols.byteLength).slice(),
    );
  }
}

const CIPHERS =
  "aes128-gcm-sha256 aes128-sha aes128-sha256 aes256-gcm-sha384 aes256-sha aes256-sha256 " +
  "dhe-psk-aes128-cbc-sha dhe-psk-aes128-cbc-sha256 dhe-psk-aes128-gcm-sha256 dhe-psk-aes256-cbc-sha " +
  "dhe-psk-aes256-cbc-sha384 dhe-psk-aes256-gcm-sha384 dhe-psk-chacha20-poly1305 " +
  "dhe-rsa-aes128-gcm-sha256 dhe-rsa-aes128-sha dhe-rsa-aes128-sha256 dhe-rsa-aes256-gcm-sha384 " +
  "dhe-rsa-aes256-sha dhe-rsa-aes256-sha256 dhe-rsa-chacha20-poly1305 ecdhe-ecdsa-aes128-gcm-sha256 " +
  "ecdhe-ecdsa-aes128-sha ecdhe-ecdsa-aes128-sha256 ecdhe-ecdsa-aes256-gcm-sha384 " +
  "ecdhe-ecdsa-aes256-sha ecdhe-ecdsa-aes256-sha384 ecdhe-ecdsa-chacha20-poly1305 " +
  "ecdhe-psk-aes128-cbc-sha ecdhe-psk-aes128-cbc-sha256 ecdhe-psk-aes256-cbc-sha " +
  "ecdhe-psk-aes256-cbc-sha384 ecdhe-psk-chacha20-poly1305 ecdhe-rsa-aes128-gcm-sha256 " +
  "ecdhe-rsa-aes128-sha ecdhe-rsa-aes128-sha256 ecdhe-rsa-aes256-gcm-sha384 ecdhe-rsa-aes256-sha " +
  "ecdhe-rsa-aes256-sha384 ecdhe-rsa-chacha20-poly1305 psk-aes128-cbc-sha psk-aes128-cbc-sha256 " +
  "psk-aes128-gcm-sha256 psk-aes256-cbc-sha psk-aes256-cbc-sha384 psk-aes256-gcm-sha384 " +
  "psk-chacha20-poly1305 rsa-psk-aes128-cbc-sha rsa-psk-aes128-cbc-sha256 rsa-psk-aes128-gcm-sha256 " +
  "rsa-psk-aes256-cbc-sha rsa-psk-aes256-cbc-sha384 rsa-psk-aes256-gcm-sha384 rsa-psk-chacha20-poly1305 " +
  "srp-aes-128-cbc-sha srp-aes-256-cbc-sha srp-rsa-aes-128-cbc-sha srp-rsa-aes-256-cbc-sha " +
  "tls_aes_128_ccm_8_sha256 tls_aes_128_ccm_sha256 tls_aes_128_gcm_sha256 tls_aes_256_gcm_sha384 " +
  "tls_chacha20_poly1305_sha256";

export const getCiphers = (): string[] => CIPHERS.split(" ");

export const CLIENT_RENEG_LIMIT = 3;
export const CLIENT_RENEG_WINDOW = 600;
export const DEFAULT_CIPHERS =
  "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:" +
  "ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:" +
  "ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:" +
  "DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:" +
  "DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA";

export const DEFAULT_ECDH_CURVE = "auto";
export const DEFAULT_MAX_VERSION = "TLSv1.3";
export const DEFAULT_MIN_VERSION = "TLSv1.2";
export const rootCertificates: string[] = [];

export default {
  TLSSocket,
  Server,
  createServer,
  connect,
  SecureContext,
  createSecureContext,
  checkServerIdentity,
  convertALPNProtocols,
  getCiphers,
  CLIENT_RENEG_LIMIT,
  CLIENT_RENEG_WINDOW,
  DEFAULT_CIPHERS,
  DEFAULT_ECDH_CURVE,
  DEFAULT_MAX_VERSION,
  DEFAULT_MIN_VERSION,
  rootCertificates,
};
