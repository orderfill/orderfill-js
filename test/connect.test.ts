/**
 * `client.connect()` and its feeds against a stand-in OrderFill (REST and WebSocket on one
 * port), for what spec §10 promises: one connect, the same account again, a wait that
 * ends in ready or login_failed, and feeds that outlive a dropped connection.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";

import { OrderFill, OrderFillError } from "../src/index";

const ID = "7d0c1b2a-0000-4000-8000-000000000000";
let created = false;
let healthReplies: (() => Response)[] = [];
let sockets: ServerWebSocket<unknown>[] = [];
let connections = 0;
let frames: any[] = [];
let positions = [{ ticket: "1", symbol: "EURUSD", side: "buy" }];
/** Orders as each door saw them, and whether the socket should die on the next one. */
let restOrders: { key: string | null }[] = [];
let wsOrders: { key: unknown }[] = [];
let dropOnOrder = false;

const account = { id: ID, platform: "mt5", login: "49867700", server: "HFMarketsGlobal-Demo", transport: "auto", label: null, status: "active", chartSymbol: null };
const json = (body: unknown, status = 200) => Response.json(body, { status });

const server = Bun.serve({
  port: 0,
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/ws") return srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 });
    if (req.method === "POST" && url.pathname === "/v1/accounts") {
      const again = created;
      created = true;
      return json({ account, notice: null, created: !again }, again ? 200 : 201);
    }
    if (url.pathname === `/v1/accounts/${ID}/health`) {
      return (healthReplies.shift() ?? (() => json({ health: { connected: true, tradeAllowed: true, pingMs: 30, build: 5000, state: "READY" } })))();
    }
    // After the login the broker's name is known (an empty label is filled from it).
    if (req.method === "GET" && url.pathname === `/v1/accounts/${ID}`) return json({ account: { ...account, label: "JOHN DOE" } });
    if (url.pathname === `/v1/accounts/${ID}/executions`) return json({ executions: [] });
    if (req.method === "POST" && url.pathname === `/v1/accounts/${ID}/orders`) {
      restOrders.push({ key: req.headers.get("idempotency-key") });
      return json({ result: { ok: true, ticket: "rest-1", price: 1.1, message: "done" } });
    }
    return json({ error: "not_found", message: "no" }, 404);
  },
  websocket: {
    open(ws) {
      connections += 1;
      sockets.push(ws);
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "connection.ready", params: { canTrade: true } }));
    },
    message(ws, raw) {
      const frame = JSON.parse(String(raw));
      frames.push(frame);
      if (frame.method === "subscribe") {
        const { accountId, stream, params } = frame.params;
        const sub = params?.symbol ? `${accountId}:${stream}:${params.symbol}` : `${accountId}:${stream}`;
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { subscription: sub, alreadySubscribed: false } }));
        // The server's current state on every subscribe (spec §10.2).
        if (stream === "positions") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "stream.data", params: { subscription: sub, accountId, stream, items: positions } }));
        }
        return;
      }
      if (frame.method === "orders.place") {
        wsOrders.push({ key: frame.params.idempotencyKey });
        if (dropOnOrder) {
          dropOnOrder = false;
          ws.close(); // the order may or may not have gone through: the client cannot know
          return;
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { result: { ok: true, ticket: "ws-1", price: 1.1, message: "done" } } }));
        return;
      }
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }));
    },
    close(ws) {
      sockets = sockets.filter((s) => s !== ws);
    },
  },
});

const base = `http://localhost:${server.port}/v1`;
const tick = (bid: number) => {
  for (const ws of sockets) {
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "stream.data", params: { subscription: `${ID}:ticks:EURUSD`, accountId: ID, stream: "ticks", items: [{ symbol: "EURUSD", bid, ask: bid + 0.0002, time: Date.now() }] } }));
  }
};
const until = async (check: () => boolean, ms = 3_000) => {
  for (let waited = 0; !check(); waited += 10) {
    if (waited > ms) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
};

beforeEach(() => {
  created = false;
  healthReplies = [];
  frames = [];
  restOrders = [];
  wsOrders = [];
  dropOnOrder = false;
});
afterAll(() => {
  void server.stop(true);
});

test("connect twice is the same account, and waits until it can trade", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base });
  const off = () => json({ health: { connected: false, tradeAllowed: false, pingMs: null, build: 0, state: "INITIALIZING" } });
  healthReplies = [off, off];
  const first = await client.connect({ login: "49867700", password: "pw", server: "HFMarketsGlobal-Demo" });
  expect(first.created).toBe(true);
  expect(first.state).toBe("ready");
  expect(healthReplies).toHaveLength(0); // it asked until connected
  const again = await client.connect({ login: "49867700", password: "pw", server: "HFMarketsGlobal-Demo" });
  expect(again.id).toBe(first.id);
  expect(again.created).toBe(false);
  expect(again.account.login).toBe("49867700"); // old `{ account: { id } }` code still reads it
  await client.close();
});

test("connect hands back the account as it is after the login, label included", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base });
  const account = await client.connect({ login: "49867700", password: "pw", server: "HFMarketsGlobal-Demo" });
  expect(account.account.label).toBe("JOHN DOE");
  const later = await client.connect({ login: "49867700", password: "pw", server: "HFMarketsGlobal-Demo", wait: false });
  expect(later.account.label).toBeNull(); // no wait, no login yet: as saved
  await client.close();
});

test("connect works with no WebSocket at all (Node before 22 without ws)", async () => {
  const saved = globalThis.WebSocket;
  // @ts-expect-error simulating Node 20
  delete globalThis.WebSocket;
  try {
    const client = new OrderFill({ token: "t", baseUrl: base });
    const account = await client.connect({ login: "49867700", password: "pw", server: "HFMarketsGlobal-Demo" });
    expect(account.account.label).toBe("JOHN DOE");
    await client.close();
  } finally {
    globalThis.WebSocket = saved;
  }
});

test("a login the broker refuses fails at once with login_failed", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base, maxRetries: 0 });
  healthReplies = [() => json({ error: "login_failed", message: "Invalid account" }, 409)];
  const error = await client.connect({ login: "1", password: "bad", server: "X" }).catch((e) => e);
  expect(error).toBeInstanceOf(OrderFillError);
  expect(error.code).toBe("login_failed");
  await client.close();
});

test("a server the platform could not find fails at once, with the platform's own words", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base, maxRetries: 0 });
  const said = 'We could not find a server named "FxPro.com-Demo06". Check it is spelled exactly as your MetaTrader login window shows it, or use the server\'s address in place of its name.';
  healthReplies = [() => json({ error: "server_unknown", message: said, details: { reason: "not_found", server: "FxPro.com-Demo06" } }, 409)];
  const started = Date.now();
  const error = await client.connect({ login: "60409449", password: "pw", server: "FxPro.com-Demo06" }).catch((e) => e);
  expect(error).toBeInstanceOf(OrderFillError);
  expect(error.code).toBe("server_unknown");
  expect(error.message).toBe(said);
  expect(error.details).toMatchObject({ reason: "not_found" });
  // 2 Dec: this was a 120-second wait ending in a generic timeout.
  expect(Date.now() - started).toBeLessThan(1_500);
  await client.close();
});

test("a server the platform is still searching for is waited on, and a timeout repeats what it last said", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base, maxRetries: 0 });
  const searching = () => json({ error: "server_unknown", message: "We are finding this server for you.", details: { searching: true } }, 409);
  healthReplies = [searching, searching, searching, searching];
  const error = await client.connect({ login: "1", password: "pw", server: "New-Live", timeoutMs: 1_200 }).catch((e) => e);
  expect(error.code).toBe("timeout");
  expect(error.details.hint).toBe("We are finding this server for you.");
  healthReplies = [];
  await client.close();
});

test("ticks read with for-await and with on(), from one feed", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base });
  const account = await client.connect({ login: "49867700", password: "pw", server: "S" });
  const feed = account.ticks("EURUSD", { latest: false });
  const heard: number[] = [];
  feed.on((t) => heard.push(t.bid));
  await feed.ready;
  tick(1.1);
  tick(1.2);
  const seen: number[] = [];
  for await (const t of feed) {
    seen.push(t.bid);
    if (seen.length === 2) break; // break stops the feed
  }
  expect(seen).toEqual([1.1, 1.2]);
  expect(heard).toEqual([1.1, 1.2]);
  expect(feed.ended).toBe(true);
  await client.close();
});

test("a dropped connection reconnects, resubscribes, and sends the positions again", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base });
  const account = await client.connect({ login: "49867700", password: "pw", server: "S" });
  const states: string[] = [];
  account.on("state", (s) => states.push(s));
  const sets: unknown[] = [];
  account.stream("positions").on((set) => sets.push(set));
  const ticks: number[] = [];
  account.ticks("EURUSD").on((t) => ticks.push(t.bid));
  await until(() => sets.length === 1);

  positions = [{ ticket: "2", symbol: "EURUSD", side: "sell" }]; // changed while down
  for (const ws of sockets) ws.close();
  await until(() => sets.length === 2 && frames.filter((f) => f.method === "subscribe" && f.params.stream === "ticks").length === 2);
  expect((sets[1] as { ticket: string }[])[0]!.ticket).toBe("2");
  tick(1.3);
  await until(() => ticks.includes(1.3));
  expect(states).toEqual(["reconnecting", "ready"]);
  await client.close();
});

test("close() while waiting to reconnect opens no new socket", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base });
  const account = await client.connect({ login: "49867700", password: "pw", server: "S" });
  await account.ticks("EURUSD").ready;
  const before = connections;
  for (const ws of sockets) ws.close();
  await client.close();
  await Bun.sleep(700); // past the first reconnect wait
  expect(connections).toBe(before);
});

test("a tick feed silent while its account is up is resubscribed", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base, staleAfterMs: 100 });
  const account = await client.connect({ login: "49867700", password: "pw", server: "S" });
  const feed = account.ticks("EURUSD");
  const states: string[] = [];
  feed.on("state", (s) => states.push(s));
  await feed.ready;
  await until(() => frames.some((f) => f.method === "unsubscribe"));
  const subscribes = frames.filter((f) => f.method === "subscribe" && f.params.stream === "ticks");
  await until(() => frames.filter((f) => f.method === "subscribe" && f.params.stream === "ticks").length > subscribes.length);
  expect(states[0]).toBe("stale");
  tick(1.4);
  await until(() => states.includes("live"));
  await client.close();
});

test("an order goes over the socket when it is open, and over REST when the client says so", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base });
  const account = await client.connect({ login: "49867700", password: "pw", server: "S" });
  await until(() => sockets.length > 0); // connect opened the socket by itself
  await Bun.sleep(20);
  const order = await account.placeOrder({ symbol: "EURUSD", side: "buy", volume: 0.01 });
  expect(order.ticket).toBe("ws-1");
  expect(restOrders).toHaveLength(0);
  expect(typeof wsOrders[0]!.key).toBe("string"); // every order carries a key
  await client.close();

  const plain = new OrderFill({ token: "t", baseUrl: base, transport: "rest" });
  const viaRest = await plain.connect({ login: "49867700", password: "pw", server: "S" });
  expect((await viaRest.placeOrder({ symbol: "EURUSD", side: "buy", volume: 0.01 })).ticket).toBe("rest-1");
  await plain.close();
});

test("a socket that dies mid-order is retried over REST with the same key: one request, not two", async () => {
  const client = new OrderFill({ token: "t", baseUrl: base });
  const account = await client.connect({ login: "49867700", password: "pw", server: "S" });
  await until(() => sockets.length > 0);
  await Bun.sleep(20);
  dropOnOrder = true;
  const order = await account.placeOrder({ symbol: "EURUSD", side: "buy", volume: 0.01 });
  expect(order.ticket).toBe("rest-1");
  expect(wsOrders).toHaveLength(1);
  expect(restOrders).toHaveLength(1);
  expect(restOrders[0]!.key).toBe(wsOrders[0]!.key as string);
  await client.close();
});
