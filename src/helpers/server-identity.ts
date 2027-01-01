// Whether a certificate belongs to a host, from Node's lib/tls.js.

import { nodeError } from "./argument-errors.js";

export interface PeerCertificate {
  subject?: { CN?: string | string[] };
  subjectaltname?: string;
}

const withoutDot = (host: string): string => host.replace(/[.]$/, "");

// only A-Z: toLowerCase() also changes letters that aren't ASCII
const splitHost = (host: string): string[] =>
  withoutDot(host)
    .replace(/[A-Z]/g, (c) => String.fromCharCode(32 + c.charCodeAt(0)))
    .split(".");

function matches(host: string[], pattern: string): boolean {
  if (!pattern) return false;
  const parts = splitHost(pattern);
  if (host.length !== parts.length || parts.includes("")) return false;
  // names outside ASCII, control characters and blanks are never accepted
  if (parts.some((part) => /[^\u0021-\u007F]/u.test(part))) return false;
  for (let i = host.length - 1; i > 0; i--) {
    if (host[i] !== parts[i]) return false;
  }

  const pieces = parts[0]!.split("*", 3);
  // a wildcard doesn't count in a name written in Punycode
  if (pieces.length === 1 || parts[0]!.includes("xn--")) return host[0] === parts[0];
  // one wildcard at most, and not directly under a top-level domain
  if (pieces.length > 2 || parts.length <= 2) return false;
  const [prefix, suffix] = pieces as [string, string];
  return (
    prefix.length + suffix.length <= host[0]!.length && host[0]!.startsWith(prefix) && host[0]!.endsWith(suffix)
  );
}

// Names with special characters are written as JSON strings, which can hold
// the separator. Reading those wrong lets a certificate claim another host.
// eslint-disable-next-line no-control-regex
const JSON_STRING = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/;

function splitEscapedNames(names: string): string[] {
  const result: string[] = [];
  let current = "";
  let offset = 0;
  while (offset !== names.length) {
    const separator = names.indexOf(",", offset);
    const quote = names.indexOf('"', offset);
    if (quote !== -1 && (separator === -1 || quote < separator)) {
      current += names.substring(offset, quote);
      const match = JSON_STRING.exec(names.substring(quote));
      if (!match) {
        throw nodeError(SyntaxError, "ERR_TLS_CERT_ALTNAME_FORMAT", "Invalid subject alternative name string");
      }
      current += JSON.parse(match[0]);
      offset = quote + match[0].length;
    } else if (separator !== -1) {
      current += names.substring(offset, separator);
      result.push(current);
      current = "";
      offset = separator + 2;
    } else {
      current += names.substring(offset);
      offset = names.length;
    }
  }
  result.push(current);
  return result;
}

/** Undefined when the certificate is for this host, otherwise why it isn't. */
export function serverIdentityError(
  hostname: string,
  cert: PeerCertificate,
  canonicalIP: (ip: string) => string | undefined,
): Error | undefined {
  const altNames = cert.subjectaltname;
  const dnsNames: string[] = [];
  const ips: (string | undefined)[] = [];
  if (altNames) {
    for (const name of altNames.includes('"') ? splitEscapedNames(altNames) : altNames.split(", ")) {
      if (name.startsWith("DNS:")) dnsNames.push(name.slice(4));
      else if (name.startsWith("IP Address:")) ips.push(canonicalIP(name.slice(11)));
    }
  }

  const host = withoutDot(`${hostname}`);
  const parts = splitHost(host);
  const ip = canonicalIP(host);
  const commonName = cert.subject?.CN;
  let reason: string;
  if (ip !== undefined) {
    if (ips.includes(ip)) return undefined;
    reason = `IP: ${host} is not in the cert's list: ${ips.join(", ")}`;
  } else if (dnsNames.length > 0) {
    if (dnsNames.some((name) => matches(parts, name))) return undefined;
    reason = `Host: ${host}. is not in the cert's altnames: ${altNames}`;
  } else if (commonName) {
    // only used when the certificate has no alternative names
    if ([commonName].flat().some((name) => matches(parts, name))) return undefined;
    reason = `Host: ${host}. is not cert's CN: ${commonName}`;
  } else {
    reason = "Cert does not contain a DNS name";
  }
  return Object.assign(
    nodeError(
      Error,
      "ERR_TLS_CERT_ALTNAME_INVALID",
      `Hostname/IP does not match certificate's altnames: ${reason}`,
    ),
    { reason, host, cert },
  );
}
