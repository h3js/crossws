import { serialize } from "node:v8";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CloudflareOptions } from "../../src/adapters/cloudflare.ts";
import type { PeerContext } from "../../src/peer.ts";

vi.mock("cloudflare:workers", () => ({ env: {}, DurableObject: class {} }));

const { default: cloudflareAdapter } = await import("../../src/adapters/cloudflare.ts");

// Minimal stand-ins for the hibernatable WebSocket API. Attachments are
// structured-cloned on write and read, like workerd, so a "woken" socket
// shares nothing in memory with the socket that was accepted.
class FakeWebSocket {
  attachment: unknown = null;

  serializeAttachment(value: unknown) {
    if (serialize(value).byteLength > 16_384) {
      throw new Error("attachment exceeds 16 KiB");
    }
    this.attachment = structuredClone(value);
  }

  deserializeAttachment() {
    return structuredClone(this.attachment);
  }

  send() {}
  close() {}
}

class FakeDurableObject {
  sockets: FakeWebSocket[] = [];
  ctx = {
    acceptWebSocket: (ws: FakeWebSocket) => this.sockets.push(ws),
    getWebSockets: () => this.sockets,
  };
}

beforeEach(() => {
  vi.stubGlobal(
    "WebSocketPair",
    class {
      0 = new FakeWebSocket();
      1 = new FakeWebSocket();
    },
  );
  // Node's Response rejects status 101.
  vi.stubGlobal(
    "Response",
    class {
      status: number;
      constructor(_body: unknown, init?: { status?: number }) {
        this.status = init?.status ?? 200;
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function createAdapter(
  options: Partial<CloudflareOptions> = {},
  upgrade: () => unknown = () => ({ context: { workspaceId: "w1", token: "secret" } }),
) {
  const seen: { hook: string; context: PeerContext }[] = [];
  const adapter = cloudflareAdapter({
    ...options,
    hooks: {
      upgrade: upgrade as any,
      open: (peer) => {
        seen.push({ hook: "open", context: { ...peer.context } });
        peer.context.openedAt = 1;
      },
      message: (peer) => {
        seen.push({ hook: "message", context: { ...peer.context } });
      },
      close: (peer) => {
        seen.push({ hook: "close", context: { ...peer.context } });
      },
    },
  });
  return { adapter, seen };
}

async function connect(options: Partial<CloudflareOptions> = {}) {
  const durable = new FakeDurableObject();
  const { adapter, seen } = createAdapter(options);
  await adapter.handleDurableUpgrade(durable as any, new Request("http://localhost/ws"));
  return { durable, seen, socket: durable.sockets[0]! };
}

// Hibernation drops every in-memory object. Rebuild the adapter and the
// socket from the stored attachment, the way a woken Durable Object does.
function hibernate(socket: FakeWebSocket, options: Partial<CloudflareOptions> = {}) {
  const woken = new FakeWebSocket();
  woken.attachment = socket.attachment;
  const durable = new FakeDurableObject();
  durable.sockets.push(woken);
  return { woken, durable, ...createAdapter(options) };
}

describe("cloudflare durable peer.context", () => {
  test("open receives the upgrade context", async () => {
    const { seen } = await connect();
    expect(seen).toEqual([{ hook: "open", context: { workspaceId: "w1", token: "secret" } }]);
  });

  test("without persistContext, a rebuilt peer starts with an empty context", async () => {
    const { socket } = await connect();
    const { adapter, durable, woken, seen } = hibernate(socket);

    await adapter.handleDurableMessage(durable as any, woken as any, "hi");

    expect(seen).toEqual([{ hook: "message", context: {} }]);
  });

  test("persistContext restores the selected fields after hibernation", async () => {
    const persistContext = (context: PeerContext) => ({ workspaceId: context.workspaceId });
    const { socket } = await connect({ persistContext });
    const { adapter, durable, woken, seen } = hibernate(socket, { persistContext });

    await adapter.handleDurableMessage(durable as any, woken as any, "hi");
    await adapter.handleDurableClose(durable as any, woken as any, 1000, "", true);

    // `token` was not selected and `openedAt` was written after the snapshot.
    expect(seen).toEqual([
      { hook: "message", context: { workspaceId: "w1" } },
      { hook: "close", context: { workspaceId: "w1" } },
    ]);
  });

  test("the snapshot ignores later changes to the returned object", async () => {
    const selected: PeerContext = { workspaceId: "w1" };
    const { socket } = await connect({ persistContext: () => selected });
    selected.workspaceId = "changed";
    (socket as any)._crosswsPeer.subscribe("chat"); // rewrites the attachment
    const { adapter, durable, woken, seen } = hibernate(socket);

    await adapter.handleDurableMessage(durable as any, woken as any, "hi");

    expect(seen).toEqual([{ hook: "message", context: { workspaceId: "w1" } }]);
  });

  test("writes to a rebuilt peer's context stay in memory", async () => {
    const persistContext = (context: PeerContext) => ({ workspaceId: context.workspaceId });
    const { socket } = await connect({ persistContext });
    const first = hibernate(socket, { persistContext });
    await first.adapter.handleDurableMessage(first.durable as any, first.woken as any, "hi");

    const peer = (first.woken as any)._crosswsPeer;
    peer.context.workspaceId = "changed";
    peer.subscribe("chat"); // rewrites the attachment

    const second = hibernate(first.woken, { persistContext });
    await second.adapter.handleDurableMessage(second.durable as any, second.woken as any, "hi");

    expect(second.seen).toEqual([{ hook: "message", context: { workspaceId: "w1" } }]);
  });

  test("returning null or undefined persists nothing", async () => {
    for (const persistContext of [() => null, () => undefined]) {
      const { socket } = await connect({ persistContext });
      expect(socket.attachment).not.toHaveProperty("c");
    }
  });

  test("a rejected upgrade doesn't call persistContext", async () => {
    const durable = new FakeDurableObject();
    const persistContext = vi.fn(() => ({}));
    const { adapter } = createAdapter({ persistContext }, () => {
      throw new Response("unauthorized", { status: 401 });
    });

    await adapter.handleDurableUpgrade(durable as any, new Request("http://localhost/ws"));

    expect(persistContext).not.toHaveBeenCalled();
    expect(durable.sockets).toEqual([]);
  });

  test.each([
    ["a non-object", () => "w1"],
    ["a value over the attachment limit", () => ({ blob: "x".repeat(20_000) })],
  ])("%s fails the upgrade before accepting", async (_label, persistContext) => {
    const durable = new FakeDurableObject();
    const { adapter, seen } = createAdapter({ persistContext: persistContext as any });

    await expect(
      adapter.handleDurableUpgrade(durable as any, new Request("http://localhost/ws")),
    ).rejects.toThrow();
    expect(durable.sockets).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("a context that can't be serialized fails the upgrade before accepting", async () => {
    const durable = new FakeDurableObject();
    const { adapter, seen } = createAdapter({ persistContext: () => ({ fn: () => {} }) });

    await expect(
      adapter.handleDurableUpgrade(durable as any, new Request("http://localhost/ws")),
    ).rejects.toThrow();
    expect(durable.sockets).toEqual([]);
    expect(seen).toEqual([]);
  });
});
