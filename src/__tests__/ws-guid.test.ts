import { describe, expect, it } from "vitest";
import { acceptKey } from "../helpers/websocket-frames";

describe("a WebSocket handshake", () => {
  it("answers the key of RFC 6455 as the RFC says", () => {
    expect(acceptKey("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });
});
