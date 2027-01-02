import { sha1 } from "@noble/hashes/sha1";
import { bytesToBase64 } from "./byte-encoding.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** The Sec-WebSocket-Accept that goes with a Sec-WebSocket-Key (RFC 6455). */
export const acceptKey = (key: string): string => bytesToBase64(sha1(key + WS_GUID));

// WebSocket frame codec

export function decodeFrame(raw: Uint8Array): {
  op: number;
  data: Uint8Array;
  consumed: number;
} | null {
  if (raw.length < 2) return null;

  const op = raw[0] & 0x0f;
  const isMasked = (raw[1] & 0x80) !== 0;
  let len = raw[1] & 0x7f;
  let cursor = 2;

  if (len === 126) {
    if (raw.length < 4) return null;
    len = (raw[2] << 8) | raw[3];
    cursor = 4;
  } else if (len === 127) {
    if (raw.length < 10) return null;
    len = (raw[6] << 24) | (raw[7] << 16) | (raw[8] << 8) | raw[9];
    cursor = 10;
  }

  if (isMasked) {
    if (raw.length < cursor + 4 + len) return null;
    const mask = raw.slice(cursor, cursor + 4);
    cursor += 4;
    const payload = new Uint8Array(len);
    for (let i = 0; i < len; i++) payload[i] = raw[cursor + i] ^ mask[i & 3];
    return { op, data: payload, consumed: cursor + len };
  }

  if (raw.length < cursor + len) return null;
  return { op, data: raw.slice(cursor, cursor + len), consumed: cursor + len };
}

export function encodeFrame(
  op: number,
  payload: Uint8Array,
  masked: boolean,
): Uint8Array {
  const pLen = payload.length;
  let headerLen = 2;
  if (pLen > 125 && pLen <= 0xffff) headerLen += 2;
  else if (pLen > 0xffff) headerLen += 8;
  if (masked) headerLen += 4;

  const frame = new Uint8Array(headerLen + pLen);
  frame[0] = 0x80 | op;

  let pos = 2;
  if (pLen <= 125) {
    frame[1] = (masked ? 0x80 : 0) | pLen;
  } else if (pLen <= 0xffff) {
    frame[1] = (masked ? 0x80 : 0) | 126;
    frame[2] = (pLen >> 8) & 0xff;
    frame[3] = pLen & 0xff;
    pos = 4;
  } else {
    frame[1] = (masked ? 0x80 : 0) | 127;
    frame[2] = 0;
    frame[3] = 0;
    frame[4] = 0;
    frame[5] = 0;
    frame[6] = (pLen >> 24) & 0xff;
    frame[7] = (pLen >> 16) & 0xff;
    frame[8] = (pLen >> 8) & 0xff;
    frame[9] = pLen & 0xff;
    pos = 10;
  }

  if (masked) {
    const maskKey = new Uint8Array(4);
    if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      crypto.getRandomValues(maskKey);
    } else {
      for (let i = 0; i < 4; i++) maskKey[i] = Math.floor(Math.random() * 256);
    }
    frame.set(maskKey, pos);
    pos += 4;
    for (let i = 0; i < pLen; i++) frame[pos + i] = payload[i] ^ maskKey[i & 3];
  } else {
    frame.set(payload, pos);
  }

  return frame;
}

