/**
 * The streaming client against a stub socket.
 *
 * What is worth testing is the behaviour that only exists here: re-subscribing after
 * a reconnect without the caller asking, and not retrying a rejected token forever.
 */
import { describe, expect, test } from "bun:test";

import { OrderFillStream, type StreamStatus } from "../src/index";

/** A minimal fake of the browser WebSocket, driveable from a test. */
class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  readonly sent: any[] = [];
  #listeners = new Map<string, ((event: any) => void)[]>();

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, handler: (event: any) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), handler]);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.emit("close", {});
  }

  emit(type: string, event: any): void {
    for (const handler of this.#listeners.get(type) ?? []) {
      handler(event);
    }
  }

  /** Server-to-client frame. */
  push(frame: unknown): void {
    this.emit("message", { data: JSON.stringify(frame) });
  }

  ready(canTrade = true): void {
    this.emit("open", {});
    this.push({ jsonrpc: "2.0", method: "connection.ready", params: { canTrade } });
  }

  /** Answer whatever request is waiting, in order. */
  answer(result: unknown): void {
    const request = this.sent.find((frame) => frame.id !== undefined && !frame.__answered);
    if (request === undefined) {
      throw new Error("nothing to answer");
    }
    request.__answered = true;
    this.push({ jsonrpc: "2.0", id: request.id, result });
  }
}

function make(onStatus?: (status: StreamStatus) => void) {
  FakeSocket.instances = [];
  const stream = new OrderFillStream({
    token: "of_live_a_b",
    url: "wss://stub.local/v1/ws",
    ...(onStatus === undefined ? {} : { onStatus }),
    WebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  return { stream, sockets: FakeSocket.instances };
}

describe("connecting", () => {
  test("sends the token in the first message, never in the URL (URLs end up in logs)", async () => {
    const { stream, sockets } = make();
    const connecting = stream.open();
    await Bun.sleep(1);
    sockets[0]?.ready();
    await connecting;
    expect(sockets[0]?.url).not.toContain("token");
    expect(sockets[0]?.sent[0]).toEqual({ jsonrpc: "2.0", method: "auth", params: { token: "of_live_a_b" } });
    stream.close();
  });

  test("a rejected token throws and is not retried", async () => {
    // A bad token will not fix itself; retrying it forever just fills logs.
    const seen: StreamStatus[] = [];
    const { stream, sockets } = make((status) => seen.push(status));
    const connecting = stream.open();
    await Bun.sleep(1);
    sockets[0]?.push({
      jsonrpc: "2.0",
      method: "connection.rejected",
      params: { error: "unauthorized", message: "Unknown or revoked API key" },
    });
    await expect(connecting).rejects.toThrow(/revoked/);
    sockets[0]?.close();
    await Bun.sleep(50);
    expect(seen.find((s) => s.state === "closed")).toMatchObject({ willRetry: false });
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe("watching", () => {
  test("delivers updates to the right listener", async () => {
    const { stream, sockets } = make();
    const connecting = stream.open();
    await Bun.sleep(1);
    sockets[0]?.ready();
    await connecting;

    const positions: unknown[][] = [];
    const watching = stream.watch("acc-1", "positions", (items) => positions.push([...items]));
    await Bun.sleep(1);
    sockets[0]?.answer({ subscription: "acc-1:positions" });
    await watching;

    sockets[0]?.push({
      jsonrpc: "2.0",
      method: "stream.data",
      params: { subscription: "acc-1:positions", items: [{ ticket: "9" }] },
    });
    expect(positions).toHaveLength(1);
    stream.close();
  });

  test("re-subscribes after a reconnect without the caller asking", async () => {
    // Otherwise a bot silently stops seeing its own fills after a network blip.
    const { stream } = make();
    const connecting = stream.open();
    await Bun.sleep(1);
    FakeSocket.instances[0]?.ready();
    await connecting;

    const watching = stream.watch("acc-1", "orders", () => {});
    await Bun.sleep(1);
    FakeSocket.instances[0]?.answer({ subscription: "acc-1:orders" });
    await watching;

    FakeSocket.instances[0]?.close();
    // Backoff is jittered; give it room.
    await Bun.sleep(1200);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);

    const reconnected = FakeSocket.instances[FakeSocket.instances.length - 1];
    reconnected?.ready();
    await Bun.sleep(20);
    expect(reconnected?.sent.some((frame) => frame.method === "subscribe")).toBe(true);
    stream.close();
  });

  test("the first connect subscribes once, not once for watch and again for restore", async () => {
    // Restoring is for reconnects. On the first connect it doubled every subscribe,
    // and on a server that raced the two, every update then arrived twice.
    const { stream } = make();
    const watching = stream.watch("acc-1", "positions", () => {});
    await Bun.sleep(1);
    FakeSocket.instances[0]?.ready();
    await Bun.sleep(5);
    FakeSocket.instances[0]?.answer({ subscription: "acc-1:positions" });
    await watching;
    await Bun.sleep(20);
    const subscribes = FakeSocket.instances[0]?.sent.filter((frame) => frame.method === "subscribe") ?? [];
    expect(subscribes).toHaveLength(1);
    stream.close();
  });

  test("an in-flight call is rejected when the socket closes, not left hanging", async () => {
    const { stream, sockets } = make();
    const connecting = stream.open();
    await Bun.sleep(1);
    sockets[0]?.ready();
    await connecting;

    const pending = stream.call("account.summary", { accountId: "acc-1" });
    await Bun.sleep(1);
    sockets[0]?.close();
    await expect(pending).rejects.toThrow(/Connection closed/);
    stream.close();
  });

  test("surfaces a server error with its code", async () => {
    const { stream, sockets } = make();
    const connecting = stream.open();
    await Bun.sleep(1);
    sockets[0]?.ready();
    await connecting;

    const call = stream.call("orders.place", { accountId: "acc-1" });
    await Bun.sleep(1);
    const request = sockets[0]?.sent.at(-1);
    sockets[0]?.push({
      jsonrpc: "2.0",
      id: request.id,
      error: {
        code: -32602,
        message: "NZDCAD is not available on this account",
        data: { error: "bad_request", status: 400, details: { hint: "Call symbols.list" } },
      },
    });
    await expect(call).rejects.toMatchObject({ code: "bad_request" });
    stream.close();
  });

  test("reconnects when nothing arrives for idleTimeoutMs, and a heartbeat keeps it open", async () => {
    // 29 Oct: a network drop left sockets half-open and the client blind for minutes.
    FakeSocket.instances = [];
    const statuses: StreamStatus[] = [];
    const stream = new OrderFillStream({
      token: "of_live_a_b",
      url: "wss://stub.local/v1/ws",
      idleTimeoutMs: 80,
      onStatus: (status) => statuses.push(status),
      WebSocket: FakeSocket as unknown as typeof WebSocket,
    });
    const connecting = stream.open();
    await Bun.sleep(1);
    FakeSocket.instances[0]?.ready();
    await connecting;
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(40);
      FakeSocket.instances[0]?.push({ jsonrpc: "2.0", method: "heartbeat" });
    }
    expect(statuses.some((s) => s.state === "closed")).toBe(false);
    await Bun.sleep(150);
    expect(statuses.some((s) => s.state === "closed" && s.willRetry)).toBe(true);
    stream.close();
  });

  test("stream.end ends the watch and says why; account.status reaches onAccountState", async () => {
    FakeSocket.instances = [];
    const states: string[] = [];
    const stream = new OrderFillStream({
      token: "of_live_a_b",
      url: "wss://stub.local/v1/ws",
      onAccountState: (accountId, state) => states.push(`${accountId}:${state}`),
      WebSocket: FakeSocket as unknown as typeof WebSocket,
    });
    const connecting = stream.open();
    await Bun.sleep(1);
    const socket = FakeSocket.instances[0]!;
    socket.ready();
    await connecting;
    const ended: string[] = [];
    const items: unknown[] = [];
    const watching = stream.watch("acc-1", "ticks", (batch) => items.push(...batch), { symbol: "XAUUSD" }, {
      onEnd: (reason) => ended.push(reason),
    });
    await Bun.sleep(1);
    socket.answer({ subscription: "acc-1:ticks:XAUUSD" });
    await watching;

    socket.push({ jsonrpc: "2.0", method: "account.status", params: { accountId: "acc-1", state: "DEGRADED" } });
    socket.push({ jsonrpc: "2.0", method: "stream.end", params: { subscription: "acc-1:ticks:XAUUSD", reason: "session_failed" } });
    socket.push({ jsonrpc: "2.0", method: "stream.data", params: { subscription: "acc-1:ticks:XAUUSD", items: [1] } });
    expect(states).toEqual(["acc-1:DEGRADED"]);
    expect(ended).toEqual(["session_failed"]);
    expect(items).toEqual([]); // the watch is over
    stream.close();
  });
});

