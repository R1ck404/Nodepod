// IP addresses: whether a text is one, and its number.

// (with a zone, such as %eth0, an IPv6 address is still one)
const BYTE = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const V4 = `(?:${BYTE}\\.){3}${BYTE}`;
const GROUP = "[\\da-fA-F]{1,4}";
const IPV4 = new RegExp(`^${V4}$`);
const IPV6 = new RegExp(
  "^(?:" +
    [
      `(?:${GROUP}:){7}(?:${GROUP}|:)`,
      `(?:${GROUP}:){6}(?:${V4}|:${GROUP}|:)`,
      // after so many groups there can be at most so many
      ...[5, 4, 3, 2, 1].map((n) => `(?:${GROUP}:){${n}}(?:(?::${GROUP}){0,${5 - n}}:${V4}|(?::${GROUP}){1,${7 - n}}|:)`),
      `:(?:(?::${GROUP}){0,5}:${V4}|(?::${GROUP}){1,7}|:)`,
    ].join("|") +
    ")(?:%[\\da-zA-Z.:-]+)?$",
);

export function isIP(addr: string): number {
  if (IPV4.test(addr)) return 4;
  return IPV6.test(addr) ? 6 : 0;
}
export function isIPv4(addr: string): boolean {
  return IPV4.test(addr);
}
export function isIPv6(addr: string): boolean {
  return IPV6.test(addr);
}

export type IPFamily = 4 | 6;
export interface ParsedIP {
  family: IPFamily;
  value: bigint;
}

export function parseIP(addr: string, family: IPFamily): ParsedIP | null {
  if (family === 4) {
    if (!isIPv4(addr)) return null;
    let value = 0n;
    for (const part of addr.split(".")) value = (value << 8n) | BigInt(part);
    return { family: 4, value };
  }
  if (!isIPv6(addr) || addr.includes("%")) return null;
  let text = addr;
  const v4Tail = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    const v4 = parseIP(v4Tail[1]!, 4)!.value;
    text =
      text.slice(0, -v4Tail[1]!.length) +
      (v4 >> 16n).toString(16) +
      ":" +
      (v4 & 0xffffn).toString(16);
  }
  const sides = text.split("::");
  const left = sides[0] ? sides[0].split(":") : [];
  const right = sides.length > 1 && sides[1] ? sides[1].split(":") : [];
  const fill = sides.length > 1 ? 8 - left.length - right.length : 0;
  const groups = [...left, ...new Array<string>(fill).fill("0"), ...right];
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt("0x" + g);
  return { family: 6, value };
}
