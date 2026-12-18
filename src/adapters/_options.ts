// Runtime adapter options shared with `WSOptions` (exported from the root entry).
//
// These types must not import runtime-specific type packages (`bun`,
// `@cloudflare/workers-types`, `cloudflare:workers`, ...) since they are not
// available to consumers and would leak their globals into any program
// reaching the root `crossws` types. See https://github.com/h3js/crossws/issues/209

import type { AdapterOptions } from "../adapter.ts";
import type { PeerContext } from "../peer.ts";

// --- bun ---

export interface BunOptions extends AdapterOptions {}

// --- deno ---

export interface DenoOptions extends AdapterOptions {}

// --- cloudflare ---

/**
 * Cloudflare Workers execution context (`ExecutionContext`).
 */
export interface CloudflareExecutionContext {
  waitUntil(promise: Promise<any>): void;
  passThroughOnException(): void;
  props?: any;
}

/**
 * Durable Object stub (`DurableObjectStub`) handling the WebSocket upgrade.
 */
export interface CloudflareDurableStub {
  fetch(input: any, init?: any): Promise<any>;
  webSocketPublish?: (topic: string, data: unknown, opts: any) => Promise<void>;
}

export interface CloudflareOptions extends AdapterOptions {
  /**
   * Durable Object binding name from environment.
   *
   * **Note:** This option will be ignored if `resolveDurableStub` is provided.
   *
   * @default "$DurableObject"
   */
  bindingName?: string;

  /**
   * Durable Object instance name.
   *
   * **Note:** This option will be ignored if `resolveDurableStub` is provided.
   *
   * @default "crossws"
   */
  instanceName?: string;

  /**
   * Custom function that resolves Durable Object binding to handle the WebSocket upgrade.
   *
   * **Note:** This option will override `bindingName` and `instanceName`.
   */
  resolveDurableStub?(
    req: Request | undefined,
    env: unknown,
    context: CloudflareExecutionContext | undefined,
  ): CloudflareDurableStub | undefined | Promise<CloudflareDurableStub | undefined>;

  /**
   * Select `peer.context` fields to restore after Durable Object hibernation.
   *
   * Called once after a successful `upgrade` hook, before the WebSocket is accepted. CrossWS
   * stores a copy of the returned object in the WebSocket attachment. When the Durable Object
   * wakes and rebuilds the peer, `peer.context` starts as a copy of that object. Later writes to
   * `peer.context` stay in memory and are not persisted.
   *
   * The value must be [structured-cloneable](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm)
   * and fit in the attachment limit together with CrossWS's own state (16 KiB). Otherwise the
   * upgrade throws before the WebSocket is accepted.
   *
   * Return `null` or `undefined` to persist nothing for a connection.
   *
   * Restored values were captured at upgrade time. Re-check anything that can expire, such as
   * authorization, in later hooks.
   */
  persistContext?: (context: PeerContext) => PeerContext | null | undefined;
}
