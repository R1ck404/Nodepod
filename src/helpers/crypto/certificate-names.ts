// The names in a certificate: as Node writes them (src/crypto/crypto_x509.cc),
// and whether a host, address or mailbox is one of them (OpenSSL's
// crypto/x509/v3_utl.c).
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.
// Copyright The OpenSSL Project Authors. Apache licence 2.0.

import { type Der, TAG } from "./der.js";

/* ------------------------------------------------------------------ */
/*  Text                                                               */
/* ------------------------------------------------------------------ */

const utf8 = new TextDecoder();
/** One character for each byte. */
export const latin1 = (bytes: Uint8Array): string => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");

export function textOf({ tag, content }: Der): string {
  if (tag === TAG.utf8) return utf8.decode(content);
  if (tag !== TAG.bmp && tag !== TAG.universal) return latin1(content);
  const size = tag === TAG.bmp ? 2 : 4;
  let text = "";
  for (let i = 0; i + size <= content.length; i += size) {
    text += String.fromCodePoint(content.subarray(i, i + size).reduce((code, byte) => code * 256 + byte, 0));
  }
  return text;
}

/* ------------------------------------------------------------------ */
/*  Distinguished names                                                */
/* ------------------------------------------------------------------ */

// (OpenSSL's short names)
const ATTRIBUTES: Record<string, string> = {
  "2.5.4.3": "CN",
  "2.5.4.4": "SN",
  "2.5.4.5": "serialNumber",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.9": "street",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "2.5.4.12": "title",
  "2.5.4.13": "description",
  "2.5.4.15": "businessCategory",
  "2.5.4.16": "postalAddress",
  "2.5.4.17": "postalCode",
  "2.5.4.18": "postOfficeBox",
  "2.5.4.20": "telephoneNumber",
  "2.5.4.41": "name",
  "2.5.4.42": "GN",
  "2.5.4.43": "initials",
  "2.5.4.44": "generationQualifier",
  "2.5.4.45": "x500UniqueIdentifier",
  "2.5.4.46": "dnQualifier",
  "2.5.4.65": "pseudonym",
  "2.5.4.72": "role",
  "2.5.4.97": "organizationIdentifier",
  "1.2.840.113549.1.9.1": "emailAddress",
  "1.2.840.113549.1.9.2": "unstructuredName",
  "1.2.840.113549.1.9.8": "unstructuredAddress",
  "0.9.2342.19200300.100.1.1": "UID",
  "0.9.2342.19200300.100.1.3": "mail",
  "0.9.2342.19200300.100.1.25": "DC",
  "1.3.6.1.4.1.311.60.2.1.1": "jurisdictionL",
  "1.3.6.1.4.1.311.60.2.1.2": "jurisdictionST",
  "1.3.6.1.4.1.311.60.2.1.3": "jurisdictionC",
};

interface Attribute {
  name: string;
  value: string;
}

/** The parts of a name, where a part is mostly one attribute. */
export const readName = (name: Der): Attribute[][] =>
  name.expect(TAG.sequence).items.map((part) =>
    part.items.map(({ items: [type, value] }) => ({ name: ATTRIBUTES[type.oid] ?? type.oid, value: textOf(value) })),
  );

/** As in RFC 2253. */
const escapeValue = (value: string, hasControls: boolean): string =>
  value.replace(/^[ #]|[,+"\\<>;]| $|[\0-\x1f\x7f]/g, (char) => {
    if (char >= " " && char !== "\x7f") return `\\${char}`;
    return hasControls ? char : `\\${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
  });

const writeParts = (parts: Attribute[][], within: string, hasControls: boolean): string[] =>
  parts.map((part) => part.map(({ name, value }) => `${name}=${escapeValue(value, hasControls)}`).join(within));

/** With each part on a line of its own. */
export const writeName = (name: Der): string => writeParts(readName(name), " + ", false).join("\n");

const comparable = (name: Der): string =>
  JSON.stringify(
    readName(name).map((part) =>
      part.map(({ name: type, value }) => [
        type,
        value
          .trim()
          .replace(/\s+/g, " ")
          .replace(/[A-Z]+/g, (letters) => letters.toLowerCase()),
      ]),
    ),
  );
export const isSameName = (a: Der, b: Der): boolean => comparable(a) === comparable(b);

/* ------------------------------------------------------------------ */
/*  Other names                                                        */
/* ------------------------------------------------------------------ */

/** The number in the tag of a general name. */
const KIND = { other: 0, email: 1, dns: 2, x400: 3, directory: 4, edi: 5, uri: 6, ip: 7, rid: 8 } as const;
const kindOf = (name: Der): number => name.tag & 0x1f;

const OTHER_NAMES: Record<string, [name: string, tag: number]> = {
  "1.3.6.1.5.5.7.8.9": ["SmtpUTF8Mailbox", TAG.utf8],
  "1.3.6.1.5.5.7.8.5": ["XmppAddr", TAG.utf8],
  "1.3.6.1.5.5.7.8.7": ["SRVName", TAG.ia5],
  "1.3.6.1.4.1.311.20.2.3": ["UPN", TAG.utf8],
  "1.3.6.1.5.5.7.8.8": ["NAIRealm", TAG.utf8],
};

/** In quotes if it would look like something else in a list. */
function quoteIfNeeded(text: string, isUnicode = false, prefix = ""): string {
  const isSafe = (isUnicode ? /^[^"\\,'\0-\x1f\x7f]*$/ : /^[^"\\,'\0-\x1f\x7f-\uffff]*$/).test(text);
  if (isSafe) return prefix + text;
  const needsCode = isUnicode ? /[\0-\x1f,\x7f]/g : /[\0-\x1f,\x7f-\uffff]/g;
  const escaped = text
    .replace(/["\\]/g, "\\$&")
    .replace(needsCode, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `"${prefix}${escaped}"`;
}

function writeIp(bytes: Uint8Array): string {
  if (bytes.length === 4) return bytes.join(".");
  if (bytes.length !== 16) return "<invalid>";
  const groups = Array.from({ length: 8 }, (_, i) => (bytes[2 * i] * 256 + bytes[2 * i + 1]).toString(16));
  return groups.join(":").toUpperCase();
}

function writeOtherName([type, value]: Der[]): string {
  const [prefix, tag] = OTHER_NAMES[type.oid] ?? [];
  const inner = value.items[0];
  if (!prefix || inner.tag !== tag) return "othername:<unsupported>";
  return `othername:${quoteIfNeeded(textOf(inner), tag === TAG.utf8, `${prefix}:`)}`;
}

export function writeGeneralName(name: Der): string {
  const { content } = name;
  switch (kindOf(name)) {
    case KIND.other:
      return writeOtherName(name.items);
    case KIND.email:
      return `email:${quoteIfNeeded(latin1(content))}`;
    case KIND.dns:
      return `DNS:${quoteIfNeeded(latin1(content))}`;
    case KIND.uri:
      return `URI:${quoteIfNeeded(latin1(content))}`;
    case KIND.directory: {
      const parts = writeParts(readName(name.items[0]).reverse().map((part) => part.reverse()), "+", true);
      return `DirName:${quoteIfNeeded(parts.join(","), true)}`;
    }
    case KIND.ip:
      return `IP Address:${writeIp(content)}`;
    case KIND.rid:
      return `Registered ID:${name.as(TAG.oid).oid}`;
    case KIND.x400:
      return "X400Name:<unsupported>";
    default:
      return "EdiPartyName:<unsupported>";
  }
}

/* ------------------------------------------------------------------ */
/*  Checks                                                             */
/* ------------------------------------------------------------------ */

export interface NameOptions {
  subject?: "default" | "always" | "never";
  wildcards?: boolean;
  partialWildcards?: boolean;
  multiLabelWildcards?: boolean;
  singleLabelSubdomains?: boolean;
}

type Matcher = (pattern: string, subject: string, options: NameOptions) => boolean;

const lower = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** A subject like ".example.org" stands for all that is below it. */
function withoutSubdomain(pattern: string, subject: string, options: NameOptions): string {
  if (subject.length < 2 || subject[0] !== "." || pattern.length <= subject.length) return pattern;
  const start = pattern.length - subject.length;
  const extra = pattern.slice(0, start);
  return extra.includes("\0") || (options.singleLabelSubdomains && extra.includes(".")) ? pattern : pattern.slice(start);
}

const matchesText: Matcher = (pattern, subject, options) => {
  const rest = withoutSubdomain(pattern, subject, options);
  return !rest.includes("\0") && lower(rest) === lower(subject);
};

/** Where the wildcard is, if there is one that is allowed: in the first of at least three labels. */
function starIn(pattern: string, options: NameOptions): number {
  const labels = pattern.split(".");
  const first = labels[0];
  const isValid =
    labels.length >= 3 && labels.every((label, i) => (i === 0 ? /^[a-z\d*-]+$/i : /^[a-z\d-]+$/i).test(label)) &&
    !labels.some((label) => label.startsWith("-") || label.endsWith("-")) &&
    /^(\*|\*[^*]+|[^*]+\*)$/.test(first) && !/^xn--/i.test(first);
  return isValid && (first === "*" || options.partialWildcards !== false) ? first.indexOf("*") : -1;
}

const matchesHost: Matcher = (pattern, subject, options) => {
  const isPart = subject.length > 1 && subject[0] === ".";
  const star = isPart || options.wildcards === false ? -1 : starIn(pattern, options);
  if (star < 0) return matchesText(pattern, subject, options);
  const before = lower(pattern.slice(0, star));
  const after = lower(pattern.slice(star + 1));
  const host = lower(subject);
  if (host.length < before.length + after.length || !host.startsWith(before) || !host.endsWith(after)) return false;
  const matched = host.slice(before.length, host.length - after.length);
  const isWhole = before === "" && after[0] === ".";
  if (isWhole ? matched === "" : host.length >= 4 && host.startsWith("xn--", before.length)) return false;
  if (matched === "*") return true;
  return (isWhole && options.multiLabelWildcards ? /^[a-z\d.-]*$/ : /^[a-z\d-]*$/).test(matched);
};

/** Only the domain is the same in capitals. */
const matchesMailbox: Matcher = (pattern, subject) => {
  if (pattern.length !== subject.length) return false;
  const at = Math.max(pattern.lastIndexOf("@"), subject.lastIndexOf("@"));
  if (at <= 0) return pattern === subject;
  return pattern.slice(0, at) === subject.slice(0, at) && lower(pattern.slice(at)) === lower(subject.slice(at));
};

/** The names of a certificate that a check looks at. */
export interface Names {
  subject: Der;
  alternatives: Der[];
}

function findName(
  names: Names,
  wanted: string,
  options: NameOptions,
  kind: number,
  attribute: string,
  matches: Matcher,
): string | undefined {
  const known = names.alternatives.filter((name) => kindOf(name) === kind).map((name) => latin1(name.content));
  const found = known.find((name) => name !== "" && matches(name, wanted, options));
  if (found !== undefined) return found;
  // the subject only counts without other names, unless it's asked for
  if (options.subject === "never" || (known.length > 0 && options.subject !== "always")) return undefined;
  const values = readName(names.subject).flat().filter(({ name }) => name === attribute);
  return values.find(({ value }) => value !== "" && matches(value, wanted, options))?.value;
}

export const findHost = (names: Names, host: string, options: NameOptions): string | undefined =>
  findName(names, host, options, KIND.dns, "CN", matchesHost);
export const findMailbox = (names: Names, mailbox: string, options: NameOptions): string | undefined =>
  findName(names, mailbox, options, KIND.email, "emailAddress", matchesMailbox);
export const hasIp = (names: Names, ip: Uint8Array): boolean =>
  names.alternatives.some((name) => kindOf(name) === KIND.ip && latin1(name.content) === latin1(ip));
