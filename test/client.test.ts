/**
 * The SDK against a stub server. What is worth testing here is the behaviour the
 * client adds on top of the API: idempotency keys it generates itself, retries
 * that are safe, and errors that carry the server's hint.
 */
import { describe, expect, test } from "bun:test";

import { OrderFill, OrderFillError, type Fetcher } from "../src/index";

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

function stub(
  handler: (seen: Seen, callNumber: number) => { status?: number; body: unknown },
): { client: OrderFill; calls: Seen[] } {
  const calls: Seen[] = [];
  const fetcher: Fetcher = async (input, init) => {
    const url = new URL(String(input));
    const seen: Seen = {
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      headers: Object.fromEntries(
        Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(seen);
    const { status = 200, body } = handler(seen, calls.length);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    client: new OrderFill({
      token: "of_live_deadbeef_secret",
      baseUrl: "https://stub.local/v1",
      fetch: fetcher,
    }),
    calls,
  };
}

describe("placing an order", () => {
  test("sends the canonical name and lets the server translate it", async () => {
    // The point of the library: no suffix handling in user code.
    const { client, calls } = stub(() => ({
      body: { result: { ok: true, ticket: "1", price: 2400, message: "done" } },
    }));
    const result = await client.account("acc-1").placeOrder({
      symbol: "XAUUSD",
      side: "buy",
      volume: 0.1,
    });
    expect(result.ticket).toBe("1");
    expect((calls[0]?.body as any).symbol).toBe("XAUUSD");
  });

  test("always carries an idempotency key, even when the caller forgets", async () => {
    // A dropped connection plus a retry must not open a second position.
    const { client, calls } = stub(() => ({
      body: { result: { ok: true, ticket: "1", price: 1, message: "done" } },
    }));
    await client.account("acc-1").placeOrder({ symbol: "EURUSD", side: "sell", volume: 0.5 });
    expect(calls[0]?.headers["idempotency-key"]).toBeString();
    expect(calls[0]?.headers["idempotency-key"]?.length).toBeGreaterThan(20);
  });

  test("a caller's own key is used unchanged, so retries across restarts work", async () => {
    const { client, calls } = stub(() => ({
      body: { result: { ok: true, ticket: "1", price: 1, message: "done" } },
    }));
    await client
      .account("acc-1")
      .placeOrder({ symbol: "EURUSD", side: "buy", volume: 1 }, "my-order-42");
    expect(calls[0]?.headers["idempotency-key"]).toBe("my-order-42");
  });
});

describe("errors", () => {
  test("surfaces the server's code, message and hint", async () => {
    // The hint exists so an agent can correct itself without reading the docs.
    const { client } = stub(() => ({
      status: 400,
      body: {
        error: "bad_request",
        message: "NZDCAD is not available on this account",
        details: { hint: "GET /v1/accounts/:id/symbols lists what this account can trade." },
        requestId: "req-7",
      },
    }));

    try {
      await client.account("acc-1").placeOrder({ symbol: "NZDCAD", side: "buy", volume: 0.1 });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(OrderFillError);
      const e = error as OrderFillError;
      expect(e.code).toBe("bad_request");
      expect(e.hint).toContain("/symbols");
      expect(e.requestId).toBe("req-7");
      expect(e.retryable).toBe(false);
    }
  });

  test("does not retry a refusal", async () => {
    // Retrying a 403 just spends the caller's rate limit on the same answer.
    const { client, calls } = stub(() => ({
      status: 403,
      body: { error: "forbidden", message: "This API key is read-only." },
    }));
    await expect(
      client.account("acc-1").placeOrder({ symbol: "EURUSD", side: "buy", volume: 0.1 }),
    ).rejects.toThrow(/read-only/);
    expect(calls).toHaveLength(1);
  });

  test("retries a rate limit and succeeds", async () => {
    const { client, calls } = stub((_seen, n) =>
      n === 1
        ? { status: 429, body: { error: "rate_limited", message: "slow down" } }
        : { body: { positions: [] } },
    );
    expect(await client.account("acc-1").positions()).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  test("gives up after maxRetries rather than hammering", async () => {
    const calls: string[] = [];
    const client = new OrderFill({
      token: "t",
      baseUrl: "https://stub.local/v1",
      maxRetries: 1,
      fetch: async (): Promise<Response> => {
        calls.push("x");
        return new Response(JSON.stringify({ error: "internal", message: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(client.accounts()).rejects.toThrow(/boom/);
    expect(calls).toHaveLength(2);
  });
  test("a request that never answers times out as a network error, instead of hanging", async () => {
    const client = new OrderFill({
      token: "t",
      baseUrl: "https://stub.local/v1",
      maxRetries: 0,
      timeoutMs: 50,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    });
    await expect(client.accounts()).rejects.toMatchObject({ code: "network" });
  });
});

describe("brokers and pairs", () => {
  test("searches brokers and lists their servers", async () => {
    const { client, calls } = stub((seen) =>
      seen.path.includes("/servers")
        ? { body: { servers: [{ name: "Exness-MT5Trial9", kind: "demo", verified: true }] } }
        : {
            body: {
              brokers: [
                {
                  slug: "exness",
                  name: "Exness",
                  popular: true,
                  connectable: true,
                  logoUrl: null,
                  defaultSymbol: "EURUSDm",
                  serverPrefixes: ["exness"],
                },
              ],
            },
          },
    );
    const brokers = await client.brokers.list("exn");
    expect(brokers[0]?.slug).toBe("exness");
    expect(calls[0]?.path).toContain("q=exn");

    const servers = await client.brokers.servers("exness");
    expect(servers[0]?.name).toBe("Exness-MT5Trial9");
  });

  test("resolves a pasted server name, and null is not a failure", async () => {
    const { client } = stub(() => ({ body: { broker: null, servers: [] } }));
    const found = await client.brokers.resolve("NobodyKnows-Live");
    expect(found.broker).toBeNull();
  });

  test("reads and overrides a pair mapping", async () => {
    const { client, calls } = stub((seen) =>
      seen.method === "PUT"
        ? {
            body: {
              symbol: { canonical: "XAUUSD", brokerSymbol: "GOLD", tradable: true, how: "override" },
            },
          }
        : {
            body: {
              symbol: {
                canonical: "XAUUSD",
                brokerSymbol: "XAUUSDm",
                tradable: true,
                how: "affix",
              },
            },
          },
    );
    expect((await client.account("a").resolveSymbol("XAUUSD")).brokerSymbol).toBe("XAUUSDm");
    const pinned = await client.account("a").setSymbolOverride("XAUUSD", "GOLD");
    expect(pinned?.how).toBe("override");
    expect(calls[1]?.method).toBe("PUT");
  });
});

describe("connecting an account", () => {
  test("passes the notice through, because the user has to see it", async () => {
    // An account on an uncatalogued broker is accepted but cannot connect yet.
    // Swallowing that produces a login that silently never happens.
    const { client } = stub(() => ({
      body: {
        account: { id: "acc-9", login: "1", server: "Tiny-Live" },
        notice: "We cannot connect to Tiny yet.",
      },
    }));
    const { notice } = await client.addAccount({
      platform: "mt5",
      login: "1",
      password: "p",
      server: "Tiny-Live",
      brokerName: "Tiny",
    });
    expect(notice).toContain("cannot connect");
  });
});

describe("the v1 contract's client rules", () => {
  const done = { body: { result: { ok: true, ticket: "1", price: null, message: "done" } } };

  test("every call that changes the account carries an idempotency key", async () => {
    const { client, calls } = stub(() => ({
      body: {
        result: { ok: true, ticket: "1", price: null, message: "done", requested: 0, closed: 0, pending: [], failures: [] },
      },
    }));
    const account = client.account("acc-1");
    await account.cancelOrder("9");
    await account.modifyPosition("9", { stopLoss: 1 });
    await account.closePosition("9", { volume: 0.05 });
    await account.closePositions({ filter: "losing" });
    expect(calls.map((c) => c.headers["idempotency-key"] !== undefined)).toEqual([true, true, true, true]);
    expect(calls[2]?.path).toBe("/v1/accounts/acc-1/positions/9?volume=0.05");
    expect(calls[3]?.path).toBe("/v1/accounts/acc-1/positions?filter=losing");
  });

  test("stops in pips or percent and closing by percent reach the server", async () => {
    const { client, calls } = stub(() => ({
      body: {
        result: { ok: true, ticket: "1", price: null, message: "done", requested: 0, closed: 0, pending: [], failures: [] },
      },
    }));
    const account = client.account("acc-1");
    await account.placeOrder({ symbol: "XAUUSD", side: "buy", volume: 0.1, stopLossPips: 20, takeProfitPercent: 1 });
    await account.modifyPosition("9", { stopLossPips: 15 });
    await account.closePosition("9", { percent: 50 });
    await account.closePositions({ symbol: "XAUUSD", percent: 50 });
    expect(calls[0]?.body).toMatchObject({ stopLossPips: 20, takeProfitPercent: 1 });
    expect(calls[1]?.body).toEqual({ stopLossPips: 15 });
    expect(calls[2]?.path).toBe("/v1/accounts/acc-1/positions/9?percent=50");
    expect(calls[3]?.path).toBe("/v1/accounts/acc-1/positions?symbol=XAUUSD&percent=50");
  });

  test("a check is not a trade: no key, and it goes to /orders/check", async () => {
    const { client, calls } = stub(() => ({ body: { check: { ok: true, margin: 1, marginFree: 2, message: "Done" } } }));
    const check = await client.account("acc-1").checkOrder({ symbol: "XAUUSD", side: "buy", volume: 0.1 });
    expect(check.ok).toBe(true);
    expect(calls[0]?.path).toBe("/v1/accounts/acc-1/orders/check");
    expect(calls[0]?.headers["idempotency-key"]).toBeUndefined();
  });

  test("not_supported is a 501 that no retry can fix, so it is not retried", async () => {
    const { client, calls } = stub(() => ({
      status: 501,
      body: { error: "not_supported", message: "quotes is not available", details: { capability: "quotes" } },
    }));
    const error = await client.account("acc-1").quote("XAUUSD").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OrderFillError);
    expect((error as OrderFillError).code).toBe("not_supported");
    expect(calls).toHaveLength(1);
  });

  test("upstream_failed is retried, with the same idempotency key each time", async () => {
    const { client, calls } = stub((_seen, n) =>
      n === 1 ? { status: 502, body: { error: "upstream_failed", message: "broker hiccup" } } : done,
    );
    await client.account("acc-1").placeOrder({ symbol: "XAUUSD", side: "buy", volume: 0.1 });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers["idempotency-key"]).toBe(calls[1]?.headers["idempotency-key"]);
  });

  test("dates in a range go out as ISO 8601", async () => {
    const { client, calls } = stub(() => ({ body: { candles: [] } }));
    await client.account("acc-1").candles("XAUUSD", { timeframe: "H1", from: new Date("2026-09-30T00:00:00Z") });
    expect(calls[0]?.path).toBe("/v1/accounts/acc-1/candles/XAUUSD?timeframe=H1&from=2026-09-30T00%3A00%3A00.000Z");
  });
});

describe("a dropped connection", () => {
  test("is retried with the same idempotency key, so the order is placed once", async () => {
    // The connection drops after the request left: the server may have the order.
    // The retry must carry the same key, so the server replays instead of re-trading.
    const keys: string[] = [];
    const fetcher: Fetcher = async (_input, init) => {
      keys.push(String((init?.headers as Record<string, string>)["idempotency-key"]));
      if (keys.length === 1) throw new TypeError("fetch failed: socket hang up");
      return new Response(JSON.stringify({ result: { ok: true, ticket: "7", price: 1, message: "done" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new OrderFill({ token: "of_live_deadbeef_secret", baseUrl: "https://stub.local/v1", fetch: fetcher });
    const result = await client.account("acc-1").placeOrder({ symbol: "EURUSD", side: "buy", volume: 0.01 });
    expect(result.ticket).toBe("7");
    expect(keys.length).toBe(2);
    expect(keys[1]).toBe(keys[0]!);
  });
});

describe("editing an account", () => {
  test("update() PATCHes only the fields given and returns the account", async () => {
    const account = { id: "acc-1", platform: "mt5", login: "1", server: "S", transport: "ea", label: "Prop", status: "active", chartSymbol: null };
    const { client, calls } = stub(() => ({ body: { account } }));
    const result = await client.account("acc-1").update({ label: "Prop", transport: "ea" });
    expect(result.label).toBe("Prop");
    expect(calls[0]!.method).toBe("PATCH");
    expect(calls[0]!.path).toBe("/v1/accounts/acc-1");
    expect(calls[0]!.body).toEqual({ label: "Prop", transport: "ea" });
  });
});

describe("TradingView alerts", () => {
  const webhook = {
    enabled: true,
    url: "https://stub.local/v1/hooks/tv/of_wh_x",
    settings: { defaultVolume: null, maxVolume: 1, closeOpposite: true, symbols: {} },
    messages: { buy: "buy {{ticker}}", sell: "sell {{ticker}}", closeAll: "close_all {{ticker}}" },
    example: null,
  };

  test("reads, turns on and changes the webhook; null clears a lot size and names keep their case", async () => {
    const { client, calls } = stub(() => ({ body: { webhook } }));
    const account = client.account("acc-1");
    expect((await account.webhook()).messages?.buy).toBe("buy {{ticker}}");
    await account.rotateWebhook();
    await account.setWebhookSettings({ defaultVolume: null, symbols: { NAS100USD: "US100" } });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /v1/accounts/acc-1/webhook",
      "POST /v1/accounts/acc-1/webhook/rotate",
      "PATCH /v1/accounts/acc-1/webhook",
    ]);
    expect(calls[2]?.body).toEqual({ defaultVolume: null, symbols: { NAS100USD: "US100" } });
  });

  test("lists deliveries and turns the webhook off", async () => {
    const { client, calls } = stub((seen) =>
      seen.method === "DELETE" ? { body: { ok: true } } : { body: { deliveries: [{ id: "d1", status: "filled" }] } },
    );
    const account = client.account("acc-1");
    expect((await account.webhookDeliveries())[0]?.status).toBe("filled");
    await account.disableWebhook();
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/accounts/acc-1/webhook" });
  });
});

describe("groups", () => {
  test("make, change, switch the master, and read what was copied", async () => {
    const group = { id: "g1", kind: "copy", accounts: [] };
    const { client, calls } = stub((seen) =>
      seen.path.endsWith("/events") ? { body: { events: [{ kind: "opened" }] } } : seen.path.endsWith("/copies") ? { body: { copies: [] } } : { body: { group } },
    );
    await client.createGroup({ name: "Copy main", kind: "copy", masterAccountId: "m", accountIds: ["f"] });
    await client.setGroupAccount("g1", "f", { enabled: false, lots: { mode: "times", value: 2 } });
    await client.setMaster("g1", "f2");
    await client.updateGroup("g1", { state: "paused" });
    expect((await client.copyEvents("g1"))[0]?.kind).toBe("opened");
    await client.copies("g1");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/groups",
      "PUT /v1/groups/g1/accounts/f",
      "PUT /v1/groups/g1/master",
      "PATCH /v1/groups/g1",
      "GET /v1/groups/g1/events",
      "GET /v1/groups/g1/copies",
    ]);
    expect(calls[1]?.body).toEqual({ enabled: false, lots: { mode: "times", value: 2 } });
    expect(calls[2]?.body).toEqual({ accountId: "f2" });
  });
});
