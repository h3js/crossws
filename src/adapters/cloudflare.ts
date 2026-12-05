import type * as CF from "@cloudflare/workers-types";
import type { DurableObject } from "cloudflare:workers";
import type { AdapterInstance, Adapter } from "../adapter.ts";
import type { CloudflareOptions, CloudflareDurableStub } from "./_options.ts";
import type * as web from "../../types/web.ts";
import { env as cfGlobalEnv } from "cloudflare:workers";
import { toBufferLike } from "../utils.ts";
import { adapterUtils, getPeers } from "../adapter.ts";
import { AdapterHookable } from "../hooks.ts";
import { Message } from "../message.ts";
import { Peer, type PeerContext } from "../peer.ts";
import { StubRequest } from "../_request.ts";
import { WSError } from "../error.ts";
import type { SyncDriver } from "../sync.ts";

export type { CloudflareOptions } from "./_options.ts";

type ResolveDurableStub = NonNullable<CloudflareOptions["resolveDurableStub"]>;

// https://developers.cloudflare.com/durable-objects/examples/websocket-hibernation-server/

const cloudflareAdapter: Adapter<CloudflareDurableAdapter, CloudflareOptions> = (opts = {}) => {
  const hooks = new AdapterHookable(opts);
  const globalPeers = new Map<string, Set<CloudflareDurablePeer | CloudflareFallbackPeer>>();

  const resolveDurableStub: ResolveDurableStub =
    opts.resolveDurableStub ||
    ((_req, env: any, _context): CloudflareDurableStub | undefined => {
      const bindingName = opts.bindingName || "$DurableObject";
      const binding = (env || cfGlobalEnv)[bindingName] as CF.DurableObjectNamespace;
      if (binding) {
        const instanceId = binding.idFromName(opts.instanceName || "crossws");
        return binding.get(instanceId);
      }
    });

  const baseUtils = adapterUtils(globalPeers, opts);
  const { publish: durablePublish, ...utils } = baseUtils;

  return {
    ...utils,
    handleUpgrade: async (request, cfEnv, cfCtx) => {
      // Upgrade request with Durable Object binding
      const stub = await resolveDurableStub(request as Request, cfEnv, cfCtx);
      if (stub) {
        return stub.fetch(request) as Promise<Response>;
      }

      // [Fallback] Upgrade request in same Worker
      const { upgradeHeaders, endResponse, context, namespace } = await hooks.upgrade(
        request as unknown as Request,
      );
      if (endResponse) {
        return endResponse as unknown as Response;
      }
      const peers = getPeers(globalPeers, namespace) as Set<CloudflareFallbackPeer>;
      const pair = new WebSocketPair() as unknown as [CF.WebSocket, CF.WebSocket];
      const client = pair[0];
      const server = pair[1];
      const peer = new CloudflareFallbackPeer({
        ws: client,
        peers,
        wsServer: server,
        request: request as unknown as Request,
        cfEnv,
        cfCtx,
        context,
        namespace,
      });
      peers.add(peer);
      server.accept();
      hooks.callHook("open", peer);
      server.addEventListener("message", (event) => {
        hooks.callHook(
          "message",
          peer,
          new Message(event.data, peer, event as unknown as MessageEvent),
        );
      });
      server.addEventListener("error", (event) => {
        peers.delete(peer);
        hooks.callHook("error", peer, new WSError(event.error));
      });
      server.addEventListener("close", (event) => {
        peers.delete(peer);
        hooks.callHook("close", peer, event);
        server.close();
      });

      return new Response(null, {
        status: 101,
        webSocket: client as unknown as WebSocket,
        headers: upgradeHeaders,
      }) as unknown as Response;
    },
    handleDurableInit: async (_obj, _state, _env) => {
      // placeholder
    },
    handleDurableUpgrade: async (obj, request) => {
      const { upgradeHeaders, endResponse, context, namespace } = await hooks.upgrade(
        request as Request,
      );
      if (endResponse) {
        return endResponse;
      }

      const persistedContext = opts.persistContext?.(context) ?? undefined;
      if (
        persistedContext !== undefined &&
        (typeof persistedContext !== "object" || Array.isArray(persistedContext))
      ) {
        throw new TypeError(
          "[crossws] `persistContext` must return an object, null, or undefined.",
        );
      }

      const peers = getPeers(globalPeers, namespace);

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      const peer = CloudflareDurablePeer._restore(
        obj,
        server as unknown as CF.WebSocket,
        request,
        namespace,
        baseUtils.sync,
        context,
        persistedContext,
      );
      peers.add(peer);
      (obj as DurableObjectPub).ctx.acceptWebSocket(server);
      await hooks.callHook("open", peer);

      return new Response(null, {
        status: 101,
        webSocket: client,
        headers: upgradeHeaders,
      });
    },
    handleDurableMessage: async (obj, ws, message) => {
      const peer = CloudflareDurablePeer._restore(
        obj,
        ws as CF.WebSocket,
        undefined,
        undefined,
        baseUtils.sync,
      );
      await hooks.callHook("message", peer, new Message(message, peer));
    },
    handleDurableClose: async (obj, ws, code, reason, wasClean) => {
      const peer = CloudflareDurablePeer._restore(
        obj,
        ws as CF.WebSocket,
        undefined,
        undefined,
        baseUtils.sync,
      );
      const peers = getPeers(globalPeers, peer.namespace);
      peers.delete(peer);
      const details = { code, reason, wasClean };
      await hooks.callHook("close", peer, details);
    },
    handleDurablePublish: async (_obj, topic, data, opts) => {
      return durablePublish(topic, data, opts);
    },
    publish: async (topic, data, opts) => {
      const stub = await resolveDurableStub(undefined, cfGlobalEnv, undefined);
      if (!stub) {
        throw new Error("[crossws] Durable Object binding cannot be resolved.");
      }
      // - Compatibility date >= 2024-04-03 or "rpc" feature flag is required
      // - We cannot check if webSocketPublish is exposed or not without RPC call
      try {
        return await stub.webSocketPublish!(topic, data, opts);
      } catch (error) {
        console.error(error);
        throw error;
      }
    },
  };
};

export default cloudflareAdapter;

// --- peer ---

class CloudflareDurablePeer extends Peer<{
  ws: AugmentedWebSocket;
  request: Request;
  peers?: never;
  durable: DurableObjectPub;
  namespace: string;
  sync?: SyncDriver;
  context?: PeerContext;
}> {
  override get peers() {
    return new Set(
      this.#getwebsockets().map((ws) =>
        CloudflareDurablePeer._restore(
          this._internal.durable,
          ws,
          undefined,
          undefined,
          this._internal.sync,
        ),
      ),
    );
  }

  #getwebsockets() {
    return this._internal.durable.ctx.getWebSockets() as unknown as (typeof this._internal.ws)[];
  }

  send(data: unknown) {
    return this._internal.ws.send(toBufferLike(data));
  }

  override subscribe(topic: string): void {
    super.subscribe(topic);
    const state = getAttachedState(this._internal.ws);
    if (!state.t) {
      state.t = new Set();
    }
    state.t.add(topic);
    setAttachedState(this._internal.ws, state);
  }

  _publish(topic: string, data: unknown): void {
    const websockets = this.#getwebsockets();
    if (websockets.length < 2 /* 1 is self! */) {
      return;
    }
    const dataBuff = toBufferLike(data);
    for (const ws of websockets) {
      if (ws === this._internal.ws) {
        continue;
      }
      const state = getAttachedState(ws);
      if (state.t?.has(topic)) {
        ws.send(dataBuff);
      }
    }
  }

  close(code?: number, reason?: string) {
    this._internal.ws.close(code, reason);
  }

  static _restore(
    durable: DurableObject,
    ws: AugmentedWebSocket,
    request?: Request | CF.Request,
    namespace?: string,
    sync?: SyncDriver,
    context?: PeerContext,
    persistedContext?: PeerContext,
  ): CloudflareDurablePeer {
    let peer = ws._crosswsPeer;
    if (peer) {
      return peer;
    }
    const state = (ws.deserializeAttachment() || {}) as AttachedState;
    if (persistedContext) {
      // Snapshot now so later changes to the returned object are not persisted.
      state.c = structuredClone(persistedContext);
    }
    peer = ws._crosswsPeer = new CloudflareDurablePeer({
      ws: ws as CF.WebSocket,
      request: (request as Request | undefined) || new StubRequest(state.u || ""),
      namespace: namespace || state.n || "" /* later throws error if empty */,
      durable: durable as DurableObjectPub,
      sync,
      // A rebuilt peer gets its own copy so in-memory writes don't leak into the attachment.
      context: context ?? (state.c ? structuredClone(state.c) : undefined),
    });
    if (state.i) {
      peer._id = state.i;
    }
    if (request?.url) {
      state.u = request.url;
    }
    state.i = peer.id;
    state.n = peer.namespace;
    setAttachedState(ws, state);
    return peer;
  }
}

class CloudflareFallbackPeer extends Peer<{
  ws: CF.WebSocket;
  request: Request;
  peers: Set<CloudflareFallbackPeer>;
  wsServer: CF.WebSocket;
  cfEnv: unknown;
  cfCtx: CF.ExecutionContext;
  context: PeerContext;
  namespace: string;
}> {
  send(data: unknown) {
    this._internal.wsServer.send(toBufferLike(data));
    return 0;
  }

  _publish(_topic: string, _message: any): void {
    // Fallback mode can't fan out: in the Workers model each WebSocket lives in
    // its own `fetch` invocation, and sending to a socket owned by another
    // request context throws "Network connection lost". Cross-connection pub/sub
    // (and therefore a sync backplane) requires Durable Objects, whose context
    // owns every (hibernatable) socket via `ctx.getWebSockets()`.
    console.warn("[crossws] [cloudflare] pub/sub support requires Durable Objects.");
  }

  close(code?: number, reason?: string) {
    this._internal.ws.close(code, reason);
  }
}

// -- attached state utils ---

function getAttachedState(ws: AugmentedWebSocket): AttachedState {
  let state = ws._crosswsState;
  if (state) {
    return state;
  }
  state = (ws.deserializeAttachment() as AttachedState) || {};
  ws._crosswsState = state;
  return state;
}

function setAttachedState(ws: AugmentedWebSocket, state: AttachedState) {
  ws._crosswsState = state;
  ws.serializeAttachment(state);
}

// --- types ---

declare class DurableObjectPub extends DurableObject {
  public ctx: DurableObject["ctx"];
  public env: any;
}

type AugmentedWebSocket = CF.WebSocket & {
  _crosswsPeer?: CloudflareDurablePeer;
  _crosswsState?: AttachedState;
};

/** Max serialized size: 16 KiB */
type AttachedState = {
  /** Subscribed topics */
  t?: Set<string>;
  /** Peer id */
  i?: string;
  /** Request url */
  u?: string;
  /** Connection namespace */
  n?: string;
  /** Peer context selected by `persistContext` */
  c?: PeerContext;
};

export interface CloudflareDurableAdapter extends AdapterInstance {
  handleUpgrade(
    req: Request | CF.Request,
    env: unknown,
    context: CF.ExecutionContext,
  ): Promise<Response>;

  handleDurableInit(obj: DurableObject, state: DurableObjectState, env: unknown): void;

  handleDurableUpgrade(obj: DurableObject, req: Request | CF.Request): Promise<Response>;

  handleDurableMessage(
    obj: DurableObject,
    ws: WebSocket | CF.WebSocket | web.WebSocket,
    message: ArrayBuffer | string,
  ): Promise<void>;

  handleDurablePublish: (
    obj: DurableObject,
    topic: string,
    data: unknown,
    opts: any,
  ) => Promise<void>;

  handleDurableClose(
    obj: DurableObject,
    ws: WebSocket | CF.WebSocket | web.WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void>;
}
