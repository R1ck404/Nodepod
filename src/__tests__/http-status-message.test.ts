import { describe, it, expect } from "vitest";
import { createServer, get, type IncomingMessage, type ServerResponse } from "../polyfills/http";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function statusOf(handler: Handler): Promise<[number, string]> {
  const server = createServer(handler);
  server.listen(0);
  try {
    const result = await server.dispatchRequest("GET", "/", {});
    return [result.statusCode, result.statusMessage];
  } finally {
    server.close();
  }
}

describe("response status messages", () => {
  it("a status set without a message gets its standard reason phrase", async () => {
    // express: res.status(404).json(...)
    expect(await statusOf((_req, res) => { res.status(404).json({ error: "no" }); })).toEqual([404, "Not Found"]);
    expect(await statusOf((_req, res) => { res.statusCode = 201; res.end(); })).toEqual([201, "Created"]);
    expect(await statusOf((_req, res) => { res.writeHead(204); res.end(); })).toEqual([204, "No Content"]);
    expect(await statusOf((_req, res) => { res.writeHead(307, { Location: "/x" }); res.end(); })).toEqual([307, "Temporary Redirect"]);
    expect(await statusOf((_req, res) => { res.statusCode = 503; res.write("down"); res.end(); })).toEqual([503, "Service Unavailable"]);
  });

  it("keeps OK for a plain 200", async () => {
    expect(await statusOf((_req, res) => { res.end("hi"); })).toEqual([200, "OK"]);
  });

  it("keeps a message the app set", async () => {
    expect(await statusOf((_req, res) => { res.statusCode = 404; res.statusMessage = "Nope"; res.end(); })).toEqual([404, "Nope"]);
    expect(await statusOf((_req, res) => { res.writeHead(500, "Broken"); res.end(); })).toEqual([500, "Broken"]);
    expect(await statusOf((_req, res) => { res.statusMessage = "Mine"; res.writeHead(400, { "X-A": "1" }); res.end(); })).toEqual([400, "Mine"]);
  });

  it("is 'unknown' for a status without a standard phrase, and unset until the headers go out, as in Node", async () => {
    let before: string | undefined = "not read";
    const result = await statusOf((_req, res) => { before = res.statusMessage; res.statusCode = 299; res.end(); });
    expect(before).toBeUndefined();
    expect(result).toEqual([299, "unknown"]);
  });

  it("reaches an http client in the same process", async () => {
    const server = createServer((_req, res) => { res.statusCode = 418; res.end(); });
    await new Promise<void>((resolve) => server.listen(19841, () => resolve()));
    try {
      const message = await new Promise<string | undefined>((resolve, reject) => {
        get("http://127.0.0.1:19841/", (res) => { res.resume(); resolve(res.statusMessage); }).on("error", reject);
      });
      expect(message).toBe("I'm a Teapot");
    } finally {
      server.close();
    }
  });
});
