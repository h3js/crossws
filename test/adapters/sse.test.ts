import { describe, beforeAll, vi, afterAll, test, expect } from "vitest";
import { wsTestsExec } from "../_utils";
import { WebSocketSSE } from "../../src/websocket/sse";
import sseAdapter from "../../src/adapters/sse";
import type { Peer } from "../../src/peer";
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

test("sse: peer.close() removes the peer and calls the close hook", async () => {
  const peers: Peer[] = [];
  const close = vi.fn();
  const ws = sseAdapter({
    hooks: {
      open: (peer) => {
        peers.push(peer);
        peer.subscribe("chat");
      },
      close,
    },
  });
  await ws.fetch(new Request("http://localhost/"));
  await ws.fetch(new Request("http://localhost/"));
  const [first, second] = peers;

  first!.close(4000, "bye");
  first!.close();

  expect(close).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledWith(first, { code: 4000, reason: "bye" });
  expect(first!.peers.has(first!)).toBe(false);
  expect(() => second!.publish("chat", "hello")).not.toThrow();
  await vi.waitFor(() => expect(first!.websocket.readyState).toBe(3 /* CLOSED */));
});

test("sse: close hook runs once when the client cancels with queued messages", async () => {
  const close = vi.fn();
  let peer: Peer;
  const ws = sseAdapter({ hooks: { open: (p) => void (peer = p), close } });
  const res = await ws.fetch(new Request("http://localhost/"));
  for (let i = 0; i < 5; i++) {
    peer!.send("hello");
  }
  peer!.close(4000, "bye");
  await res.body!.cancel();
  expect(close).toHaveBeenCalledOnce();
});

test("sse: peer closed in the open hook is not registered", async () => {
  let peer: Peer;
  const ws = sseAdapter({
    bidir: true,
    hooks: {
      open: (p) => {
        peer = p;
        p.close();
      },
    },
  });
  await ws.fetch(new Request("http://localhost/"));
  expect(peer!.peers.size).toBe(0);
});
