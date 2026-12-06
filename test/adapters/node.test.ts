import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { Agent, createServer, request, Server, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { getRandomPort, waitForPort } from "get-port-please";
import nodeAdapter from "../../src/adapters/node";
import { defineHooks } from "../../src/index";
import { createDemo } from "../fixture/_shared";
import { wsTests, pingPongTests } from "../tests";
import { wsConnect } from "../_utils";

describe("node", () => {
  let server: Server;
  let url: string;
  let ws: ReturnType<typeof createDemo<typeof nodeAdapter>>;

  beforeAll(async () => {
    ws = createDemo(nodeAdapter);
    server = createServer((req, res) => {
      if (req.url === "/peers") {
        return res.end(
          JSON.stringify({
            peers: [...ws.peers].flatMap(([namespace, peers]) =>
              [...peers].map((p) => `${namespace}:${p.id}`),
            ),
          }),
        );
      } else if (req.url!.startsWith("/publish")) {
        const q = new URLSearchParams(req.url!.split("?")[1]);
        const topic = q.get("topic") || "";
        const message = q.get("message") || "";
        if (topic && message) {
          ws.publish(topic, message);
          return res.end("published");
        }
      }
      res.end("ok");
    });
    server.on("upgrade", ws.handleUpgrade);
    const port = await getRandomPort("localhost");
    url = `ws://localhost:${port}/`;
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  afterAll(() => {
    ws.closeAll();
    server.close();
  });

  wsTests(() => url, {
    adapter: "node",
  });

  pingPongTests(() => url);

  test("forcefully terminates when force=true", async () => {
    // Open a peer of our own so the assertion never depends on leftovers.
    await wsConnect(url);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const peers = [...ws.peers.values()].flatMap((peers) => [...peers]);
    expect(peers.length).toBeGreaterThan(0);
    ws.closeAll(undefined, undefined, true);
    for (const peer of peers) {
      expect(peer.websocket.readyState).toBe(2 /* CLOSING */);
    }
  });
});

// Sends a WebSocket handshake on a raw socket and returns the raw response
// bytes, read until the socket closes.
function rawUpgrade(port: number, path: string) {
  return new Promise<string>((resolve) => {
    const socket = openUpgrade(port, path);
    let data = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => (data += chunk));
    socket.on("error", () => {});
    socket.on("close", () => resolve(data));
  });
}

function openUpgrade(port: number, path: string) {
  const socket = connect(port, "localhost");
  socket.write(
    [
      `GET ${path} HTTP/1.1`,
      `host: localhost:${port}`,
      "connection: Upgrade",
      "upgrade: websocket",
      "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version: 13",
    ].join("\r\n") + "\r\n\r\n",
  );
  return socket;
}

function parseHead(raw: string) {
  const [head, ...body] = raw.split("\r\n\r\n");
  const [status, ...lines] = head!.split("\r\n");
  const headers = lines.map((line) => line.split(": ")[0]!.toLowerCase());
  const get = (name: string) =>
    lines
      .filter((line) => line.toLowerCase().startsWith(`${name}:`))
      .map((line) => line.slice(name.length + 1).trim());
  return { status, headers, get, body: body.join("\r\n\r\n") };
}

// The socket is destroyed after an upgrade rejection, so the response must say
// `connection: close` or keep-alive clients pool the dead socket (#221). The
// body is close-delimited, so framing/keep-alive headers from the app are
// dropped, while other `connection` tokens are kept.
describe("node (upgrade rejection response)", () => {
  let server: Server;
  let port: number;
  let ws: ReturnType<typeof nodeAdapter>;

  beforeAll(async () => {
    ws = nodeAdapter({
      hooks: defineHooks({
        upgrade(req) {
          const query = new URL(req.url).search;
          if (query === "?keep-alive") {
            return new Response("unauthorized", {
              status: 401,
              headers: {
                "content-length": "12",
                connection: "keep-alive",
                "keep-alive": "timeout=5",
                "transfer-encoding": "chunked",
              },
            });
          }
          if (query === "?content-length") {
            return new Response("unauthorized", {
              status: 401,
              headers: { "content-length": "12" },
            });
          }
          if (query === "?upgrade-required") {
            return new Response("upgrade required", {
              status: 426,
              headers: { upgrade: "websocket", connection: "Upgrade" },
            });
          }
        },
      }),
    });
    server = createServer((_req, res) => res.end("ok"));
    server.on("upgrade", ws.handleUpgrade);
    port = await getRandomPort("localhost");
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  afterAll(async () => {
    await ws.close();
    server.close();
  });

  test("replaces app keep-alive headers with `connection: close`", async () => {
    const res = parseHead(await rawUpgrade(port, "/?keep-alive"));
    expect(res.status).toBe("HTTP/1.1 401 ");
    expect(res.get("connection")).toEqual(["close"]);
    expect(res.headers).not.toContain("keep-alive");
    expect(res.headers).not.toContain("transfer-encoding");
    expect(res.get("content-length")).toEqual(["12"]);
    expect(res.body).toBe("unauthorized");
  });

  test("keeps other `connection` tokens", async () => {
    const res = parseHead(await rawUpgrade(port, "/?upgrade-required"));
    expect(res.status).toBe("HTTP/1.1 426 ");
    expect(res.get("connection")).toEqual(["upgrade, close"]);
    expect(res.get("upgrade")).toEqual(["websocket"]);
  });

  // Before the fix the agent pooled the socket, and the next request failed
  // on it with "socket hang up".
  test("keep-alive agents do not reuse the socket", async () => {
    const agent = new Agent({ keepAlive: true });
    const sockets = new Set<unknown>();
    for (let i = 0; i < 3; i++) {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(`http://localhost:${port}/?content-length`, {
          agent,
          headers: {
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
          },
        });
        req.on("socket", (socket) => sockets.add(socket));
        req.on("response", (res) => res.resume().on("end", () => resolve(res)));
        req.on("error", reject);
        req.end();
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers.connection).toBe("close");
    }
    agent.destroy();
    expect(sockets.size).toBe(3);
  });
});

// `handleUpgrade` runs fire-and-forget from the server's `upgrade` listener on a
// raw socket that has no `error` listener, so any failure while handling the
// handshake or writing a rejection must not crash the process.
describe("node (upgrade rejection robustness)", () => {
  let server: Server;
  let port: number;
  let ws: ReturnType<typeof nodeAdapter>;
  let unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  const consoleError = vi.fn();
  let consoleSpy: { mockRestore: () => void };
  const endless = { pulls: 0, cancelled: false };
  const slowBody = { pulls: 0, cancelled: false };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll(async () => {
    process.on("uncaughtException", onUnhandled);
    process.on("unhandledRejection", onUnhandled);
    consoleSpy = vi.spyOn(console, "error").mockImplementation(consoleError);
    ws = nodeAdapter({
      hooks: defineHooks({
        async upgrade(req) {
          switch (new URL(req.url).search) {
            case "?slow": {
              await sleep(100);
              return new Response("unauthorized", { status: 401 });
            }
            case "?body-error": {
              const body = new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("partial"));
                  setTimeout(() => controller.error(new Error("upstream cut off")), 10);
                },
              });
              return new Response(body, { status: 401 });
            }
            case "?endless": {
              const chunk = new Uint8Array(64 * 1024);
              const body = new ReadableStream({
                pull(controller) {
                  // Bounded, so a regression can't exhaust memory.
                  if (++endless.pulls > 1000) controller.close();
                  else controller.enqueue(chunk);
                },
                cancel() {
                  endless.cancelled = true;
                },
              });
              return new Response(body, { status: 503 });
            }
            case "?slow-body": {
              // e.g. a proxied upstream response that trickles in.
              const body = new ReadableStream({
                async pull(controller) {
                  // Bounded, so a regression can't keep pulling forever.
                  if (++slowBody.pulls > 20) return controller.close();
                  await sleep(100);
                  controller.enqueue(new TextEncoder().encode("chunk"));
                },
                cancel() {
                  slowBody.cancelled = true;
                },
              });
              return new Response(body, { status: 401 });
            }
            case "?network-error": {
              return Response.error();
            }
            case "?latin1": {
              return new Response("x", {
                status: 403,
                statusText: "Accès refusé",
                headers: { "www-authenticate": 'Bearer realm="Zürich"' },
              });
            }
            case "?status-text-crlf": {
              // Some Response implementations validate `statusText` lazily or
              // not at all (e.g. srvx's `FastResponse`).
              const res = new Response("x", { status: 401 });
              Object.defineProperty(res, "statusText", {
                value: "Unauthorized\r\nset-cookie: session=attacker",
              });
              return res;
            }
            case "?throw": {
              throw new Error("hook failed");
            }
            case "?locked-body": {
              const res = new Response("already read", { status: 401 });
              res.body!.getReader();
              return res;
            }
          }
        },
      }),
    });
    server = createServer((_req, res) => res.end("ok"));
    server.on("upgrade", ws.handleUpgrade);
    port = await getRandomPort("localhost");
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  beforeEach(() => {
    unhandled = [];
    consoleError.mockClear();
  });

  afterEach(async () => {
    // Give stray socket errors a chance to surface.
    await sleep(50);
    expect(unhandled).toEqual([]);
  });

  afterAll(async () => {
    process.off("uncaughtException", onUnhandled);
    process.off("unhandledRejection", onUnhandled);
    consoleSpy.mockRestore();
    await ws.close();
    server.close();
  });

  test("survives a client reset during an async hook", async () => {
    const socket = openUpgrade(port, "/?slow");
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("connect", resolve));
    await sleep(20);
    socket.resetAndDestroy();
    await sleep(150);
  });

  // The rejection is then written to a closed socket (EPIPE).
  test("survives a client that disconnects during an async hook", async () => {
    const socket = openUpgrade(port, "/?slow");
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("connect", resolve));
    await sleep(20);
    socket.destroy();
    await sleep(150);
  });

  test("closes the socket when the body errors", async () => {
    const res = parseHead(await rawUpgrade(port, "/?body-error"));
    expect(res.status).toBe("HTTP/1.1 401 ");
    expect(res.body).toBe("partial");
    expect(consoleError).toHaveBeenCalledWith(
      "[crossws] [node] Failed to write upgrade rejection body:",
      expect.objectContaining({ message: "upstream cut off" }),
    );
  });

  test("reads the body only as fast as the client does, and cancels it when the client leaves", async () => {
    const socket = openUpgrade(port, "/?endless");
    socket.on("error", () => {});
    socket.pause();
    await sleep(300);
    // A few MB fit in the kernel socket buffers; the rest must wait.
    expect(endless.pulls).toBeGreaterThan(0);
    expect(endless.pulls).toBeLessThan(500);
    socket.destroy();
    for (let i = 0; i < 20 && !endless.cancelled; i++) {
      await sleep(25);
    }
    expect(endless.cancelled).toBe(true);
  });

  // A reset destroys the server socket while a `read()` is pending, so the
  // next write fails and `close` has already fired: `sendResponse` must not
  // wait on it forever, and the source must still be cancelled.
  test("cancels a slow body when the client resets mid-response", async () => {
    const socket = openUpgrade(port, "/?slow-body");
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("data", resolve));
    socket.resetAndDestroy();
    for (let i = 0; i < 20 && !slowBody.cancelled; i++) {
      await sleep(25);
    }
    expect(slowBody.cancelled).toBe(true);
  });

  test("sends `Response.error()` as a 500", async () => {
    const res = parseHead(await rawUpgrade(port, "/?network-error"));
    expect(res.status).toBe("HTTP/1.1 500 ");
  });

  test("responds with a 500 when the body can't be read", async () => {
    const res = parseHead(await rawUpgrade(port, "/?locked-body"));
    expect(res.status).toBe("HTTP/1.1 500 ");
    expect(res.body).toBe("Internal Server Error");
    expect(consoleError).toHaveBeenCalledWith(
      "[crossws] [node] Invalid upgrade rejection response:",
      expect.any(TypeError),
    );
  });

  test("writes the status text and headers as latin1", async () => {
    const res = parseHead(await rawUpgrade(port, "/?latin1"));
    expect(res.status).toBe("HTTP/1.1 403 Accès refusé");
    expect(res.get("www-authenticate")).toEqual(['Bearer realm="Zürich"']);
  });

  test("never lets the status text split the response", async () => {
    const res = parseHead(await rawUpgrade(port, "/?status-text-crlf"));
    expect(res.status).toBe("HTTP/1.1 401 Unauthorizedset-cookie: session=attacker");
    expect(res.headers).not.toContain("set-cookie");
  });

  test("logs a failed hook and responds with a 500", async () => {
    const res = parseHead(await rawUpgrade(port, "/?throw"));
    expect(res.status).toBe("HTTP/1.1 500 ");
    expect(res.body).toBe("Internal Server Error");
    expect(consoleError).toHaveBeenCalledWith(
      "[crossws] [node] `upgrade` hook failed:",
      expect.objectContaining({ message: "hook failed" }),
    );
  });
});

// Half-open connections (laptop sleep, NAT/mobile idle timeout, power loss)
// vanish without ever delivering a TCP FIN/RST, so `ws` never emits `'close'`
// and the peer leaks forever. The `idleTimeout` option pings peers and
// terminates any that miss the pong. Simulated here with an `autoPong: false`
// client that receives pings but never answers them.
describe("node (idleTimeout terminates unresponsive peers)", () => {
  let server: Server;
  let url: string;
  let ws: ReturnType<typeof nodeAdapter>;
  const closes: Array<{ code: number | undefined }> = [];

  beforeAll(async () => {
    ws = nodeAdapter({
      idleTimeout: 0.04, // seconds (40ms) — fast sweep for the test
      hooks: defineHooks({
        close(_peer, details) {
          closes.push({ code: details.code });
        },
      }),
    });
    server = createServer((_req, res) => res.end("ok"));
    server.on("upgrade", ws.handleUpgrade);
    const port = await getRandomPort("localhost");
    url = `ws://localhost:${port}/`;
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  afterAll(async () => {
    await ws.close();
    server.close();
  });

  test("terminates a peer that never answers pings", async () => {
    // A well-behaved client auto-pongs and must survive the heartbeat.
    const alive = new WebSocket(url);
    await new Promise((resolve) => alive.on("open", resolve));

    // A silent client never pongs -> the sweep must terminate it.
    const dead = new WebSocket(url, { autoPong: false });
    const deadClosed = new Promise<number>((resolve) => dead.on("close", (code) => resolve(code)));
    await new Promise((resolve) => dead.on("open", resolve));

    // First sweep marks not-alive + pings; second sweep (no pong seen)
    // terminates. Allow a few intervals of slack.
    const closeCode = await Promise.race([
      deadClosed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("dead peer was not terminated")), 1000),
      ),
    ]);
    expect(closeCode).toBe(1006);
    expect(alive.readyState).toBe(WebSocket.OPEN);
    // The server-side `close` hook fires a tick after `terminate()` destroys the
    // socket — wait for it so downstream teardown (proxy upstream close) is
    // exercised through the normal path.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closes.some((c) => c.code === 1006)).toBe(true);

    alive.close();
  });
});

// Regression: with `clientTracking: false` (or a user-supplied `wss` created
// that way), `ws` leaves `wss.clients` `undefined`. The idle sweep — default-on
// since `idleTimeout` defaults to 30 — used to iterate `wss.clients` and threw
// `TypeError: undefined is not iterable` every tick. crossws now tracks its own
// sockets, so the sweep still detects and terminates dead peers without crashing.
describe("node (idleTimeout with clientTracking disabled)", () => {
  let server: Server;
  let url: string;
  let ws: ReturnType<typeof nodeAdapter>;

  beforeAll(async () => {
    ws = nodeAdapter({
      idleTimeout: 0.04, // seconds (40ms) — fast sweep for the test
      serverOptions: { clientTracking: false },
    });
    server = createServer((_req, res) => res.end("ok"));
    server.on("upgrade", ws.handleUpgrade);
    const port = await getRandomPort("localhost");
    url = `ws://localhost:${port}/`;
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  afterAll(async () => {
    await ws.close();
    server.close();
  });

  test("sweep terminates a silent peer without touching wss.clients", async () => {
    const dead = new WebSocket(url, { autoPong: false });
    const deadClosed = new Promise<number>((resolve) => dead.on("close", (code) => resolve(code)));
    await new Promise((resolve) => dead.on("open", resolve));

    const closeCode = await Promise.race([
      deadClosed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("dead peer was not terminated")), 1000),
      ),
    ]);
    expect(closeCode).toBe(1006);
  });
});

// Regression: `NodePeer._publish` derived `isBinary` from the raw payload, so a
// non-string value (a plain object, which `toBufferLike` serializes to a JSON
// string) was broadcast as a *binary* frame. The `_publish` fan-out path is only
// hit by subscribers other than the first (the first receives via `peer.send`,
// which was already correct), so the test needs two subscribers and asserts the
// second one receives a text frame.
describe("node (publish object frame type)", () => {
  let server: Server;
  let url: string;
  let ws: ReturnType<typeof nodeAdapter>;

  beforeAll(async () => {
    ws = nodeAdapter({
      hooks: defineHooks({
        open(peer) {
          peer.subscribe("room");
        },
      }),
    });
    server = createServer((_req, res) => res.end("ok"));
    server.on("upgrade", ws.handleUpgrade);
    const port = await getRandomPort("localhost");
    url = `ws://localhost:${port}/`;
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  afterAll(() => {
    ws.closeAll();
    server.close();
  });

  test("publishing a plain object delivers a text frame, not binary", async () => {
    const clientA = await wsConnect(url); // first subscriber -> receives via send()
    const clientB = await wsConnect(url); // later subscriber -> receives via _publish()
    // Let both open hooks subscribe to "room" before publishing.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Inspect the raw frame on B: a text frame arrives as a string, a binary
    // frame as an ArrayBuffer (wsConnect sets binaryType = "arraybuffer").
    const frame = new Promise<{ isString: boolean; data: unknown }>((resolve) => {
      clientB.ws.addEventListener("message", (event) => {
        resolve({ isString: typeof event.data === "string", data: event.data });
      });
    });
    void clientA;

    ws.publish("room", { hello: "world" });

    const received = await frame;
    expect(received.isString).toBe(true);
    expect(JSON.parse(received.data as string)).toEqual({ hello: "world" });
  });
});

// `peer.request` must be the request the `upgrade` hook authorized (e.g. srvx's
// `NodeRequest` passed as `webRequest`), not a fresh proxy rebuilt from the raw
// `Host`/`req.url`, which would drop its URL semantics and any attached state.
describe("node (peer.request reuses the upgrade request)", () => {
  let server: Server;
  let url: string;
  let ws: ReturnType<typeof nodeAdapter>;
  const seen: { upgrade?: Request; open?: Request } = {};

  beforeAll(async () => {
    ws = nodeAdapter({
      hooks: defineHooks({
        upgrade(req) {
          seen.upgrade = req;
        },
        open(peer) {
          seen.open = peer.request;
        },
      }),
    });
    server = createServer((_req, res) => res.end("ok"));
    server.on("upgrade", (req, socket, head) => {
      const webRequest = new Request(`https://app.example.com${req.url}`, {
        headers: req.headers as Record<string, string>,
      });
      ws.handleUpgrade(req, socket, head, webRequest);
    });
    const port = await getRandomPort("localhost");
    url = `ws://localhost:${port}/room?x=1`;
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  afterAll(() => {
    ws.closeAll();
    server.close();
  });

  test("open hook sees the same request object as the upgrade hook", async () => {
    await wsConnect(url);
    await expect.poll(() => seen.open).toBeDefined();
    expect(seen.open).toBe(seen.upgrade);
    expect(seen.open!.url).toBe("https://app.example.com/room?x=1");
  });
});

// `permessage-deflate` is negotiated from `ws`'s server-wide options, so a
// per-connection `perMessageDeflate` returned by the `upgrade` hook overrides
// that option for the handshake only. The `ws` client offers the extension by
// default.
describe("node (per-connection perMessageDeflate)", () => {
  let server: Server;
  let url: string;
  let ws: ReturnType<typeof nodeAdapter>;
  const big = "x".repeat(64 * 1024);
  const small = "x".repeat(512);

  beforeAll(async () => {
    ws = nodeAdapter({
      hooks: defineHooks({
        upgrade(req) {
          const mode = new URL(req.url).searchParams.get("deflate");
          const headers = { "x-mode": mode || "default" };
          if (mode === "on") return { headers, perMessageDeflate: true };
          if (mode === "takeover") return { headers, perMessageDeflate: { threshold: 1024 } };
          if (mode === "no-takeover") {
            return {
              headers,
              perMessageDeflate: { serverNoContextTakeover: true, threshold: 1024 },
            };
          }
          if (mode === "tuned") {
            return { headers, perMessageDeflate: { serverNoContextTakeover: true, threshold: 0 } };
          }
          if (mode === "off") return { headers, perMessageDeflate: false };
          return { headers };
        },
        message(peer, message) {
          if (message.text() === "big") {
            peer.send(big);
          } else if (message.text() === "subscribe") {
            peer.subscribe("room");
            peer.send("subscribed");
          } else if (message.text() === "publish") {
            peer.publish("room", big);
          } else if (message.text() === "small") {
            peer.send(small);
          } else if (message.text() === "big-uncompressed") {
            peer.send(big, { compress: false });
          }
        },
      }),
    });
    server = createServer((_req, res) => res.end("ok"));
    server.on("upgrade", ws.handleUpgrade);
    const port = await getRandomPort("localhost");
    url = `ws://localhost:${port}/`;
    await new Promise<void>((resolve) => server.listen(port, resolve));
    await waitForPort(port);
  });

  afterAll(async () => {
    await ws.close();
    server.close();
  });

  const open = async (query: string) => {
    const client = new WebSocket(`${url}?${query}`);
    const upgradeHeaders = new Promise<Record<string, unknown>>((resolve) =>
      client.on("upgrade", (res) => resolve(res.headers)),
    );
    await new Promise((resolve, reject) => {
      client.on("open", resolve);
      client.on("error", reject);
    });
    return { client, headers: await upgradeHeaders };
  };

  // Bytes the client read off the wire to receive the reply to `command`.
  const wireBytes = async (client: WebSocket, command: string, expected = big) => {
    const socket = (client as unknown as { _socket: { bytesRead: number } })._socket;
    const before = socket.bytesRead;
    const reply = new Promise<string>((resolve) => client.once("message", (d) => resolve(`${d}`)));
    client.send(command);
    expect(await reply).toBe(expected);
    return socket.bytesRead - before;
  };

  test("disabled by default", async () => {
    const { client, headers } = await open("deflate=");
    expect(client.extensions).toBe("");
    expect(headers["x-mode"]).toBe("default");
    expect(await wireBytes(client, "big")).toBeGreaterThan(big.length);
    client.close();
  });

  test("negotiated and applied to sends when the hook returns `true`", async () => {
    const { client, headers } = await open("deflate=on");
    // The override is scoped to its own handshake.
    const { client: plain } = await open("deflate=");
    expect(plain.extensions).toBe("");
    plain.close();
    expect(client.extensions).toContain("permessage-deflate");
    expect(headers["x-mode"]).toBe("on");
    expect(await wireBytes(client, "big")).toBeLessThan(1024);
    expect(await wireBytes(client, "big-uncompressed")).toBeGreaterThan(big.length);
    client.close();
  });

  // `ws` only honors `threshold` without server context takeover; the docs rely
  // on this, so pin it down.
  test("`threshold` applies only with `serverNoContextTakeover`", async () => {
    const { client: takeover } = await open("deflate=takeover");
    expect(await wireBytes(takeover, "small", small)).toBeLessThan(small.length);
    takeover.close();

    const { client: noTakeover } = await open("deflate=no-takeover");
    expect(await wireBytes(noTakeover, "small", small)).toBeGreaterThan(small.length);
    expect(await wireBytes(noTakeover, "big")).toBeLessThan(1024);
    noTakeover.close();
  });

  test("accepts ws-style tuning options", async () => {
    for (let i = 0; i < 2; i++) {
      const { client, headers } = await open("deflate=tuned");
      expect(headers["sec-websocket-extensions"]).toContain("server_no_context_takeover");
      expect(await wireBytes(client, "big")).toBeLessThan(1024);
      client.close();
    }
  });

  test("publish fan-out is compressed too", async () => {
    // Two subscribers so delivery covers both `send()` and the `_publish` loop.
    const subscribers = await Promise.all([open("deflate=on"), open("deflate=on")]);
    for (const { client } of subscribers) {
      const ack = new Promise((resolve) => client.once("message", resolve));
      client.send("subscribe");
      await ack;
    }
    const sockets = subscribers.map(
      ({ client }) => (client as unknown as { _socket: { bytesRead: number } })._socket,
    );
    const before = sockets.map((s) => s.bytesRead);
    const received = subscribers.map(
      ({ client }) =>
        new Promise<string>((resolve) => client.once("message", (d) => resolve(`${d}`))),
    );
    ws.publish("room", big);
    expect(await Promise.all(received)).toEqual([big, big]);
    sockets.forEach((s, i) => expect(s.bytesRead - before[i]!).toBeLessThan(1024));
    for (const { client } of subscribers) client.close();
  });

  test("`false` refuses the extension even when enabled server-wide", async () => {
    const adapter = nodeAdapter({
      serverOptions: { perMessageDeflate: true },
      hooks: defineHooks({ upgrade: () => ({ perMessageDeflate: false }) }),
    });
    const srv = createServer((_req, res) => res.end("ok"));
    srv.on("upgrade", adapter.handleUpgrade);
    const port = await getRandomPort("localhost");
    await new Promise<void>((resolve) => srv.listen(port, resolve));
    const client = new WebSocket(`ws://localhost:${port}/`);
    await new Promise((resolve) => client.on("open", resolve));
    expect(client.extensions).toBe("");
    client.close();
    await adapter.close();
    srv.close();
  });

  test("keeps a user-supplied `wss`'s options, clients and lifecycle", async () => {
    let verified = 0;
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: 16,
      verifyClient: () => (verified++, true),
    });
    const adapter = nodeAdapter({
      wss: wss as any,
      hooks: defineHooks({ upgrade: () => ({ perMessageDeflate: true }) }),
    });
    const srv = createServer((_req, res) => res.end("ok"));
    srv.on("upgrade", adapter.handleUpgrade);
    const port = await getRandomPort("localhost");
    await new Promise<void>((resolve) => srv.listen(port, resolve));

    const client = new WebSocket(`ws://localhost:${port}/`);
    await new Promise((resolve) => client.on("open", resolve));
    expect(client.extensions).toContain("permessage-deflate");
    expect(verified).toBe(1);
    expect(wss.clients.size).toBe(1);
    expect(wss.options.perMessageDeflate).toBe(false);

    const closed = new Promise<number>((resolve) => client.on("close", resolve));
    client.send("x".repeat(64)); // over `maxPayload`
    expect(await closed).toBe(1009);

    // A closed server refuses new handshakes, compressed or not.
    wss.close();
    const refused = new WebSocket(`ws://localhost:${port}/`);
    const status = await new Promise<number>((resolve) =>
      refused.on("unexpected-response", (_req, res) => resolve(res.statusCode!)),
    );
    expect(status).toBe(503);

    await adapter.close();
    srv.close();
  });

  test("per-connection options keep the server's process-wide `concurrencyLimit`", async () => {
    // `verifyClient` runs synchronously inside the handshake, while the
    // per-connection override is applied.
    let seen: unknown;
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: { concurrencyLimit: 4 },
      verifyClient: () => ((seen = wss.options.perMessageDeflate), true),
    });
    const adapter = nodeAdapter({
      wss: wss as any,
      hooks: defineHooks({ upgrade: () => ({ perMessageDeflate: { threshold: 0 } }) }),
    });
    const srv = createServer((_req, res) => res.end("ok"));
    srv.on("upgrade", adapter.handleUpgrade);
    const port = await getRandomPort("localhost");
    await new Promise<void>((resolve) => srv.listen(port, resolve));

    const client = new WebSocket(`ws://localhost:${port}/`);
    await new Promise((resolve) => client.on("open", resolve));
    expect(seen).toEqual({ threshold: 0, concurrencyLimit: 4 });
    expect(wss.options.perMessageDeflate).toEqual({ concurrencyLimit: 4 });

    client.close();
    await adapter.close();
    srv.close();
  });
});

describe("node (hook error handling #228)", () => {
  test("routes sync throw and async rejection in open/message/close hooks to error hook without crashing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("uncaughtException", onUnhandled);
    process.on("unhandledRejection", onUnhandled);

    const errors: unknown[] = [];
    let closedCount = 0;
    const adapter = nodeAdapter({
      hooks: defineHooks({
        open(peer) {
          if (new URL(peer.request!.url).search === "?sync-open") {
            throw new Error("sync-open-boom");
          }
          if (new URL(peer.request!.url).search === "?async-open") {
            return Promise.reject(new Error("async-open-boom"));
          }
        },
        message(_peer, message) {
          if (message.text() === "sync-msg") {
            throw new Error("sync-msg-boom");
          }
          if (message.text() === "async-msg") {
            return Promise.reject(new Error("async-msg-boom"));
          }
        },
        close() {
          closedCount++;
          throw new Error("sync-close-boom");
        },
        error(_peer, error) {
          errors.push(error);
        },
      }),
    });

    const srv = createServer((_req, res) => res.end("ok"));
    srv.on("upgrade", adapter.handleUpgrade);
    const port = await getRandomPort("localhost");
    await new Promise<void>((resolve) => srv.listen(port, resolve));

    try {
      // 1. Synchronous throw in `open`
      const c1 = new WebSocket(`ws://localhost:${port}/?sync-open`);
      await new Promise((resolve) => c1.on("open", resolve));
      c1.close();
      await new Promise((resolve) => c1.on("close", resolve));

      // 2. Async rejection in `open` + sync/async message failures
      const c2 = new WebSocket(`ws://localhost:${port}/?async-open`);
      await new Promise((resolve) => c2.on("open", resolve));
      c2.send("sync-msg");
      c2.send("async-msg");
      await vi.waitFor(() => expect(errors.length).toBeGreaterThanOrEqual(4));
      c2.close();
      await new Promise((resolve) => c2.on("close", resolve));

      await vi.waitFor(() => {
        expect(closedCount).toBe(2);
        expect(errors.length).toBe(6);
      });

      // Every thrown error is wrapped in WSError (without infinite recursion)
      for (const err of errors) {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).name).toBe("WSError");
      }

      // Listeners were attached before `open`, so disconnect cleaned up all peers
      const remainingPeers = [...adapter.peers.values()].flatMap((set) => [...set]);
      expect(remainingPeers).toEqual([]);

      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUnhandled);
      process.off("unhandledRejection", onUnhandled);
      await adapter.close();
      srv.close();
    }
  });

  test("survives open hook errors when no error hook is set or when the error hook itself throws", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("uncaughtException", onUnhandled);
    process.on("unhandledRejection", onUnhandled);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const adapterWithoutErrorHook = nodeAdapter({
      hooks: defineHooks({
        open() {
          throw new Error("open-without-error-hook");
        },
        message(peer, msg) {
          peer.send(`echo:${msg.text()}`);
        },
      }),
    });
    const adapterWithThrowingErrorHook = nodeAdapter({
      hooks: defineHooks({
        open() {
          throw new Error("open-triggering-error-hook");
        },
        error() {
          throw new Error("error-hook-boom");
        },
      }),
    });

    const srv1 = createServer((_req, res) => res.end("ok"));
    srv1.on("upgrade", adapterWithoutErrorHook.handleUpgrade);
    const port1 = await getRandomPort("localhost");
    await new Promise<void>((resolve) => srv1.listen(port1, resolve));

    const srv2 = createServer((_req, res) => res.end("ok"));
    srv2.on("upgrade", adapterWithThrowingErrorHook.handleUpgrade);
    const port2 = await getRandomPort("localhost");
    await new Promise<void>((resolve) => srv2.listen(port2, resolve));

    try {
      const c1 = new WebSocket(`ws://localhost:${port1}/`);
      await new Promise((resolve) => c1.on("open", resolve));
      c1.send("alive");
      const [reply] = await new Promise<[Buffer]>((resolve) =>
        c1.on("message", (data) => resolve([data as Buffer])),
      );
      expect(reply.toString()).toBe("echo:alive");
      c1.close();
      await new Promise((resolve) => c1.on("close", resolve));

      const c2 = new WebSocket(`ws://localhost:${port2}/`);
      await new Promise((resolve) => c2.on("open", resolve));
      await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
      c2.close();
      await new Promise((resolve) => c2.on("close", resolve));

      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      consoleError.mockRestore();
      process.off("uncaughtException", onUnhandled);
      process.off("unhandledRejection", onUnhandled);
      await adapterWithoutErrorHook.close();
      await adapterWithThrowingErrorHook.close();
      srv1.close();
      srv2.close();
    }
  });

  test("wraps non-Error hook failures such as Symbols without throwing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("uncaughtException", onUnhandled);
    process.on("unhandledRejection", onUnhandled);

    const errors: unknown[] = [];
    const unstringifiable = {
      toString() {
        throw new Error("cannot stringify");
      },
    };
    const adapter = nodeAdapter({
      hooks: defineHooks({
        open(peer) {
          const search = new URL(peer.request!.url).search;
          if (search === "?sync-symbol") {
            throw Symbol("sync-boom");
          }
          if (search === "?async-symbol") {
            return Promise.reject(Symbol("async-boom"));
          }
          if (search === "?unstringifiable") {
            throw unstringifiable;
          }
        },
        error(_peer, error) {
          errors.push(error);
        },
      }),
    });

    const srv = createServer((_req, res) => res.end("ok"));
    srv.on("upgrade", adapter.handleUpgrade);
    const port = await getRandomPort("localhost");
    await new Promise<void>((resolve) => srv.listen(port, resolve));

    try {
      const c1 = new WebSocket(`ws://localhost:${port}/?sync-symbol`);
      await new Promise((resolve) => c1.on("open", resolve));
      await vi.waitFor(() => expect(errors.length).toBe(1));
      c1.close();
      await new Promise((resolve) => c1.on("close", resolve));

      const c2 = new WebSocket(`ws://localhost:${port}/?async-symbol`);
      await new Promise((resolve) => c2.on("open", resolve));
      await vi.waitFor(() => expect(errors.length).toBe(2));
      c2.close();
      await new Promise((resolve) => c2.on("close", resolve));

      const c3 = new WebSocket(`ws://localhost:${port}/?unstringifiable`);
      await new Promise((resolve) => c3.on("open", resolve));
      await vi.waitFor(() => expect(errors.length).toBe(3));
      c3.close();
      await new Promise((resolve) => c3.on("close", resolve));

      for (const err of errors) {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).name).toBe("WSError");
      }
      for (const symErr of errors.slice(0, 2) as Error[]) {
        expect(typeof symErr.cause).toBe("symbol");
        expect(symErr.message).toMatch(/^Symbol\((sync|async)-boom\)$/);
      }
      const hostileErr = errors[2] as Error;
      expect(hostileErr.message).toBe("Unknown error");
      expect(hostileErr.cause).toBe(unstringifiable);

      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUnhandled);
      process.off("unhandledRejection", onUnhandled);
      await adapter.close();
      srv.close();
    }
  });
});
