import { describe, expect, test, vi } from "vitest";
import type * as CF from "@cloudflare/workers-types";
import type { DurableObject } from "cloudflare:workers";
import type { Peer } from "../src/peer.ts";

vi.mock("cloudflare:workers", () => ({
  env: {},
}));

const { default: cloudflareAdapter } = await import("../src/adapters/cloudflare.ts");
const { WSError } = await import("../src/error.ts");

function createFakeDurableWs(attachment?: Record<string, unknown>) {
  let stored = attachment;
  return {
    send: vi.fn(),
    close: vi.fn(),
    serializeAttachment(value: unknown) {
      stored = value as Record<string, unknown>;
    },
    deserializeAttachment() {
      return stored;
    },
  } as unknown as CF.WebSocket;
}

function createFakeDurableObj(sockets: CF.WebSocket[]) {
  return {
    ctx: {
      acceptWebSocket: vi.fn(),
      getWebSockets: () => sockets,
    },
    env: {},
  } as unknown as DurableObject;
}

describe("cloudflareAdapter handleDurableError", () => {
  test("restores hibernated peer, removes active peer from namespace set, and invokes error hook", async () => {
    const errors: Array<{ peerId: string; namespace: string; url: string; error: unknown }> = [];
    let messagePeer: Peer | undefined;

    const adapter = cloudflareAdapter({
      hooks: {
        message(peer) {
          messagePeer = peer;
        },
        error(peer, error) {
          errors.push({
            peerId: peer.id,
            namespace: peer.namespace,
            url: peer.request.url,
            error,
          });
        },
      },
    });

    const fakeWs = createFakeDurableWs({
      i: "peer-1",
      u: "http://localhost/chat",
      n: "/chat",
    });
    const coldWs = createFakeDurableWs({
      i: "peer-2",
      u: "http://localhost/room",
      n: "/room",
    });
    const fakeObj = createFakeDurableObj([fakeWs, coldWs]);

    // Register peer-1 into namespace peers, matching an active connection
    await adapter.handleDurableMessage(fakeObj, fakeWs, "hello");
    expect(messagePeer).toBeDefined();
    const chatPeers = new Set<Peer>([messagePeer!]);
    adapter.peers.set("/chat", chatPeers);

    const activeBoom = new Error("durable-socket-failed");
    await adapter.handleDurableError(fakeObj, fakeWs, activeBoom);

    expect(chatPeers.has(messagePeer!)).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.peerId).toBe("peer-1");
    expect(errors[0]?.namespace).toBe("/chat");
    expect(errors[0]?.url).toBe("http://localhost/chat");
    expect(errors[0]?.error).toBeInstanceOf(WSError);
    expect((errors[0]?.error as Error | undefined)?.message).toContain("durable-socket-failed");

    // Verify cold hibernation wakeup with only serialized attachment
    await adapter.handleDurableError(fakeObj, coldWs, "hibernated-error");

    expect(errors).toHaveLength(2);
    expect(errors[1]?.peerId).toBe("peer-2");
    expect(errors[1]?.namespace).toBe("/room");
    expect(errors[1]?.url).toBe("http://localhost/room");
    expect(errors[1]?.error).toBeInstanceOf(WSError);
    expect((errors[1]?.error as Error | undefined)?.message).toContain("hibernated-error");
  });
});
