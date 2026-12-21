import { describe, beforeAll, vi, afterAll, test, expect } from "vitest";
import { wsTestsExec } from "../_utils";
import { WebSocketSSE } from "../../src/websocket/sse";
import sseAdapter from "../../src/adapters/sse";
import * as undici from "undici";

globalThis.EventSource = globalThis.EventSource || (undici.EventSource as any);

describe("sse", () => {
  beforeAll(() => {
    vi.stubGlobal("WebSocket", WebSocketSSE);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  wsTestsExec("deno run --unstable-byonm -A ./sse.ts", {
    adapter: "sse",
    resHeaders: false, // works but not testable
  });
});

test("sse: multi-line messages keep their line breaks", async () => {
  const ws = sseAdapter({
    hooks: {
      open: (peer) => {
        peer.send("line1\nline2\r\nline3\rline4");
      },
    },
  });
  const res = await ws.fetch(new Request("http://localhost/"));
  const reader = res.body!.getReader();
  const { value } = await reader.read();
  expect(new TextDecoder().decode(value)).toBe(
    "event: message\ndata: line1\ndata: line2\ndata: line3\ndata: line4\n\n",
  );
  await reader.cancel();
});
