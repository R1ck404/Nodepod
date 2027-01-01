import { describe, expect, it, vi } from "vitest";
import * as http from "../polyfills/http";

// Node ends the program here. A dev server in a browser tab goes on: the
// request is answered with a 500, and the reason is shown.
describe("a handler that fails", () => {
  const answer = async (handler: (req: any, res: any) => unknown) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { statusCode, body } = await http.createServer(handler as any).dispatchRequest("GET", "/x", {});
      return [statusCode, String(body), error.mock.calls.flat().join("").split("\n")[0]];
    } finally {
      error.mockRestore();
      write.mockRestore();
    }
  };
  const reason = "[nodepod] error on GET /x: broken";

  it("answers with a 500", async () => {
    expect(await answer(() => { throw new Error("broken"); })).toEqual([500, "Internal Server Error", reason]);
    expect(await answer(async () => { throw new Error("broken"); })).toEqual([500, "Internal Server Error", reason]);
  });

  it("ends an answer that was under way", async () => {
    expect(await answer((_req, res) => {
      res.write("half");
      throw new Error("broken");
    })).toEqual([200, "half", reason]);
  });
});
