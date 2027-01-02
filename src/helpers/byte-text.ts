// What processes write, as text. Workers and the shell pass it on so. It is
// UTF-8, but it doesn't have to be, and a piece of it can begin or end halfway
// a character: each byte that isn't part of a character becomes one of
// U+DC80-U+DCFF, which no valid text has by itself, so that nothing gets lost.

const ESCAPE = 0xdc00;
const ESCAPED = /[\udc80-\udcff]/;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** How many bytes the character at `at` has, or 0 if there is none. */
function characterLength(bytes: Uint8Array, at: number): number {
  const first = bytes[at];
  if (first < 0x80) return 1;
  const length = first >= 0xc2 && first < 0xe0 ? 2 : first >= 0xe0 && first < 0xf0 ? 3 : first >= 0xf0 && first < 0xf5 ? 4 : 0;
  if (!length || at + length > bytes.length) return 0;
  for (let i = 1; i < length; i++) if ((bytes[at + i] & 0xc0) !== 0x80) return 0;
  // (written longer than needed, half of a pair, or past the last character)
  const second = bytes[at + 1];
  if ((first === 0xe0 && second < 0xa0) || (first === 0xed && second >= 0xa0)) return 0;
  if ((first === 0xf0 && second < 0x90) || (first === 0xf4 && second >= 0x90)) return 0;
  return length;
}

export function bytesToText(bytes: Uint8Array): string {
  // (shared memory can't be decoded)
  if (!(bytes.buffer instanceof ArrayBuffer)) bytes = new Uint8Array(bytes);
  try {
    return decoder.decode(bytes);
  } catch {
    let text = "";
    let start = 0;
    for (let at = 0; at < bytes.length; ) {
      const length = characterLength(bytes, at);
      if (!length) {
        text += decoder.decode(bytes.subarray(start, at)) + String.fromCharCode(ESCAPE | bytes[at]);
        start = at + 1;
      }
      at += length || 1;
    }
    return text + decoder.decode(bytes.subarray(start));
  }
}

const isEscape = (text: string, at: number): boolean => {
  const code = text.charCodeAt(at);
  // (half of a pair is at the same place)
  return code >= 0xdc80 && code <= 0xdcff && !(at > 0 && (text.charCodeAt(at - 1) & 0xfc00) === 0xd800);
};

export function textToBytes(text: string): Uint8Array<ArrayBuffer> {
  if (!ESCAPED.test(text)) return encoder.encode(text);
  const pieces: Uint8Array[] = [];
  let start = 0;
  for (let at = 0; at < text.length; at++) {
    if (!isEscape(text, at)) continue;
    if (at > start) pieces.push(encoder.encode(text.slice(start, at)));
    pieces.push(Uint8Array.of(text.charCodeAt(at) & 0xff));
    start = at + 1;
  }
  if (!pieces.length) return encoder.encode(text);
  pieces.push(encoder.encode(text.slice(start)));
  const bytes = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
  let at = 0;
  for (const piece of pieces) {
    bytes.set(piece, at);
    at += piece.length;
  }
  return bytes;
}

/** All of an output as it is shown: U+FFFD stands for what isn't a character. */
export const shownText = (text: string): string =>
  ESCAPED.test(text) ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(textToBytes(text)) : text;

/** The same for an output that comes in pieces: half a character waits for the rest. */
export class TextPieces {
  private rest: Uint8Array | null = null;

  next(text: string): string {
    if (!this.rest && !ESCAPED.test(text)) return text;
    let bytes = textToBytes(text);
    if (this.rest) {
      const joined = new Uint8Array(this.rest.length + bytes.length);
      joined.set(this.rest);
      joined.set(bytes, this.rest.length);
      bytes = joined;
    }
    const end = bytes.length - unfinishedLength(bytes);
    this.rest = end < bytes.length ? bytes.slice(end) : null;
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, end));
  }
}

/** How many bytes at the end are the beginning of a character. */
function unfinishedLength(bytes: Uint8Array): number {
  for (let back = 1; back <= 3 && back <= bytes.length; back++) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 && byte < 0xf5 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc2 ? 2 : 1;
    return byte < 0xf5 && length > back ? back : 0;
  }
  return 0;
}
