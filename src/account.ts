/** Everything you do to one trading account, by id. */
import type {
  AccountChanges,
  Account,
  AccountSnapshot,
  AccountSummary,
  ApiKey,
  Broker,
  BrokerServer,
  Candle,
  CandleQuery,
  Capabilities,
  ClosePositionOptions,
  ClosePositionsOptions,
  CloseSummary,
  AddAccountResult,
  ConnectAccountInput,
  ConnectInput,
  HistoricalOrder,
  Execution,
  Health,
  Instant,
  Instrument,
  Invoice,
  KeyScope,
  MarginInput,
  ModifyOrderInput,
  ModifyPositionInput,
  MintedKey,
  Order,
  OrderCheck,
  OrderResult,
  PlaceOrderInput,
  Position,
  ProfitInput,
  Quote,
  ResolvedSymbol,
  SymbolMap,
  SymbolsQuery,
  SymbolsResult,
  Webhook,
  WebhookDelivery,
  WebhookSettingsChanges,
  Team,
  TeamMembership,
  TimeRange,
} from "./types.js";

/** Query strings take Unix milliseconds or ISO 8601; a Date becomes the latter. */
const instant = (value: Instant | undefined): string | undefined =>
  value === undefined ? undefined : value instanceof Date ? value.toISOString() : String(value);

export type Requester = <T>(
  method: string,
  path: string,
  init?: {
    body?: unknown;
    idempotencyKey?: string;
    query?: Record<string, string | undefined>;
    /** The same call as a socket method, for a client that has a socket open (spec §10.3). */
    ws?: { method: string; params: Record<string, unknown> };
  },
) => Promise<T>;

/** Everything you do to one trading account. */
export class AccountHandle {
  readonly #id: string;
  readonly #request: Requester;

  constructor(id: string, request: Requester) {
    this.#id = id;
    this.#request = request;
  }

  get id(): string {
    return this.#id;
  }

  #path(suffix = ""): string {
    return `/accounts/${encodeURIComponent(this.#id)}${suffix}`;
  }

  get(): Promise<Account> {
    return this.#request<{ account: Account }>("GET", this.#path()).then((r) => r.account);
  }

  /**
   * Change the stored password, name, chart symbol or connection mode. A new password
   * clears `login_failed`; a new password, symbol or mode makes the next call log in fresh.
   */
  update(changes: AccountChanges): Promise<Account> {
    return this.#request<{ account: Account }>("PATCH", this.#path(), { body: changes }).then((r) => r.account);
  }

  /** Disconnect and delete the account and its stored credentials. Open positions stay open. */
  disconnect(): Promise<void> {
    return this.#request<{ ok: boolean }>("DELETE", this.#path()).then(() => undefined);
  }

  /** What this account's platform supports. Never connects the account. */
  capabilities(): Promise<Capabilities> {
    return this.#request<{ capabilities: Capabilities }>("GET", this.#path("/capabilities")).then(
      (r) => r.capabilities,
    );
  }

  /** Balance, positions and working orders in one round trip. */
  summary(): Promise<AccountSummary> {
    return this.#request("GET", this.#path("/summary"));
  }

  /**
   * Connected to the broker and allowed to trade right now, with the last round trip.
   * `{ wake: false }` answers without logging the account in (`state: "CLOSED"` if it is not).
   */
  health(options: { wake?: boolean } = {}): Promise<Health> {
    return this.#request<{ health: Health }>("GET", this.#path("/health"), {
      query: { wake: options.wake === false ? "false" : undefined },
    }).then((r) => r.health);
  }

  /** Balance, equity, margin. `summary().account`, for when that is all you want. */
  info(): Promise<AccountSnapshot> {
    return this.summary().then((r) => r.account);
  }

  positions(): Promise<readonly Position[]> {
    return this.#request<{ positions: Position[] }>("GET", this.#path("/positions")).then(
      (r) => r.positions,
    );
  }

  orders(): Promise<readonly Order[]> {
    return this.#request<{ orders: Order[] }>("GET", this.#path("/orders")).then((r) => r.orders);
  }

  /** Fills, including closes. The last 24 hours unless you say otherwise. */
  executions(range: TimeRange = {}): Promise<readonly Execution[]> {
    return this.#request<{ executions: Execution[] }>("GET", this.#path("/executions"), {
      query: { from: instant(range.from), to: instant(range.to) },
    }).then((r) => r.executions);
  }

  /** Finished orders (filled, cancelled, rejected, expired), newest last. The last 24 hours unless you say otherwise. */
  orderHistory(range: TimeRange = {}): Promise<readonly HistoricalOrder[]> {
    return this.#request<{ orders: HistoricalOrder[] }>("GET", this.#path("/orders/history"), {
      query: { from: instant(range.from), to: instant(range.to) },
    }).then((r) => r.orders);
  }

  /**
   * The latest bid and ask. For prices that move while you watch, use the connected
   * account's `ticks(symbol)` instead of calling this in a loop.
   */
  quote(symbol: string): Promise<Quote> {
    return this.#request<{ quote: Quote }>("GET", this.#path(`/quotes/${encodeURIComponent(symbol)}`)).then(
      (r) => r.quote,
    );
  }

  /**
   * Price history: `{ timeframe, count }` for the latest N, newest last, or
   * `{ timeframe, from, to }` for a range. At most 5,000 candles per call.
   */
  candles(symbol: string, query: CandleQuery): Promise<readonly Candle[]> {
    return this.#request<{ candles: Candle[] }>("GET", this.#path(`/candles/${encodeURIComponent(symbol)}`), {
      query: {
        timeframe: query.timeframe,
        from: instant(query.from),
        to: instant(query.to),
        count: query.count === undefined ? undefined : String(query.count),
      },
    }).then((r) => r.candles);
  }

  /** Margin an order would tie up, in the account currency. Prices at the market when `price` is omitted. */
  marginFor(input: MarginInput): Promise<{ margin: number; price: number }> {
    return this.#request("POST", this.#path("/margin"), { body: input });
  }

  /** Profit or loss between two prices, in the account currency. Sizes a stop from a risk amount. */
  profitFor(input: ProfitInput): Promise<{ profit: number }> {
    return this.#request("POST", this.#path("/profit"), { body: input });
  }

  /** Contract details for every symbol on the account. */
  instruments(): Promise<readonly Instrument[]> {
    return this.#request<{ instruments: Instrument[] }>("GET", this.#path("/instruments")).then(
      (r) => r.instruments,
    );
  }

  /**
   * What this account can trade, with both spellings. `{ all: true }` adds the
   * instruments no canonical name covers; `{ q }` filters by either name.
   */
  symbols(query: SymbolsQuery = {}): Promise<SymbolsResult> {
    return this.#request("GET", this.#path("/symbols"), {
      query: { q: query.q, all: query.all === undefined ? undefined : String(query.all) },
    });
  }

  /**
   * What one name resolves to here. Worth calling once when you are unsure;
   * `placeOrder` does the same resolution itself, so this is for looking rather
   * than a step you have to take.
   */
  resolveSymbol(symbol: string): Promise<ResolvedSymbol> {
    return this.#request<{ symbol: ResolvedSymbol }>(
      "GET",
      this.#path(`/symbols/${encodeURIComponent(symbol)}`),
    ).then((r) => r.symbol);
  }

  /**
   * Pin a canonical name to a specific broker symbol, or pass null to clear it
   * and hand the name back to the resolver. Your override always wins.
   */
  setSymbolOverride(canonical: string, brokerSymbol: string | null): Promise<ResolvedSymbol | null> {
    return this.#request<{ symbol: ResolvedSymbol | null }>(
      "PUT",
      this.#path(`/symbols/${encodeURIComponent(canonical)}`),
      { body: { brokerSymbol } },
    ).then((r) => r.symbol);
  }

  /**
   * Replace this account's symbol map: canonical name → spellings to try, in
   * order. A pin from `setSymbolOverride` still wins. Answers with `symbols()`
   * as it resolves now; `{}` clears the map.
   */
  setSymbolMap(map: SymbolMap): Promise<SymbolsResult> {
    return this.#request("PUT", this.#path("/symbols"), { body: { symbolMap: map } });
  }

  // ── TradingView alerts ──────────────────────────────────────────────────

  /** The account's TradingView webhook: its URL, settings and messages ready to paste. */
  webhook(): Promise<Webhook> {
    return this.#request<{ webhook: Webhook }>("GET", this.#path("/webhook")).then((r) => r.webhook);
  }

  /** Turn the webhook on, or replace its URL. The old URL stops working at once. */
  rotateWebhook(): Promise<Webhook> {
    return this.#request<{ webhook: Webhook }>("POST", this.#path("/webhook/rotate")).then((r) => r.webhook);
  }

  /** Change some of the webhook's settings; the rest stay as they are. */
  setWebhookSettings(changes: WebhookSettingsChanges): Promise<Webhook> {
    return this.#request<{ webhook: Webhook }>("PATCH", this.#path("/webhook"), { body: changes }).then((r) => r.webhook);
  }

  /** Turn the webhook off. Alerts sent to its URL stop trading at once. */
  disableWebhook(): Promise<void> {
    return this.#request<{ ok: boolean }>("DELETE", this.#path("/webhook")).then(() => undefined);
  }

  /** The last 200 alerts this account received, newest first, with what each did. */
  webhookDeliveries(): Promise<WebhookDelivery[]> {
    return this.#request<{ deliveries: WebhookDelivery[] }>("GET", this.#path("/webhook/deliveries")).then((r) => r.deliveries);
  }

  // ── trading ──────────────────────────────────────────────────────────────
  //
  // Every call below that changes the account sends an idempotency key, made
  // here when you do not supply one. That is what makes a retry after a dropped
  // connection safe: the same key returns the first result instead of acting
  // twice. If you retry across process restarts, pass your own stable key.

  /** Place an order using a canonical symbol name. */
  placeOrder(input: PlaceOrderInput, idempotencyKey?: string): Promise<OrderResult> {
    return this.#request<{ result: OrderResult }>("POST", this.#path("/orders"), {
      body: input,
      idempotencyKey: idempotencyKey ?? crypto.randomUUID(),
      ws: { method: "orders.place", params: { accountId: this.#id, ...input } },
    }).then((r) => r.result);
  }

  /** What the broker would say to this order, margin included, without sending it. */
  checkOrder(input: PlaceOrderInput): Promise<OrderCheck> {
    return this.#request<{ check: OrderCheck }>("POST", this.#path("/orders/check"), { body: input }).then(
      (r) => r.check,
    );
  }

  cancelOrder(ticket: string, idempotencyKey?: string): Promise<OrderResult> {
    return this.#request<{ result: OrderResult }>("DELETE", this.#path(`/orders/${encodeURIComponent(ticket)}`), {
      idempotencyKey: idempotencyKey ?? crypto.randomUUID(),
      ws: { method: "orders.cancel", params: { accountId: this.#id, ticket } },
    }).then((r) => r.result);
  }

  /** Move a pending order's price or stops. Anything you leave out is kept. */
  modifyOrder(
    ticket: string,
    changes: ModifyOrderInput,
    idempotencyKey?: string,
  ): Promise<OrderResult> {
    return this.#request<{ result: OrderResult }>(
      "PATCH",
      this.#path(`/orders/${encodeURIComponent(ticket)}`),
      {
        body: changes,
        idempotencyKey: idempotencyKey ?? crypto.randomUUID(),
        ws: { method: "orders.modify", params: { accountId: this.#id, ticket, ...changes } },
      },
    ).then((r) => r.result);
  }

  modifyPosition(
    ticket: string,
    changes: ModifyPositionInput,
    idempotencyKey?: string,
  ): Promise<OrderResult> {
    return this.#request<{ result: OrderResult }>(
      "PATCH",
      this.#path(`/positions/${encodeURIComponent(ticket)}`),
      {
        body: changes,
        idempotencyKey: idempotencyKey ?? crypto.randomUUID(),
        ws: { method: "positions.modify", params: { accountId: this.#id, ticket, ...changes } },
      },
    ).then((r) => r.result);
  }

  /** Close at market, or part of it with `{ volume }` (lots) or `{ percent }`. */
  closePosition(ticket: string, options: ClosePositionOptions = {}, idempotencyKey?: string): Promise<OrderResult> {
    return this.#request<{ result: OrderResult }>(
      "DELETE",
      this.#path(`/positions/${encodeURIComponent(ticket)}`),
      {
        query: {
          volume: options.volume === undefined ? undefined : String(options.volume),
          percent: options.percent === undefined ? undefined : String(options.percent),
        },
        idempotencyKey: idempotencyKey ?? crypto.randomUUID(),
        ws: { method: "positions.close", params: { accountId: this.#id, ticket, ...options } },
      },
    ).then((r) => r.result);
  }

  /**
   * Close every open position, or those on one symbol, or only the winners or
   * losers. Positions whose close was accepted but not yet confirmed come back
   * in `pending`: they are not failures.
   */
  closePositions(
    options: ClosePositionsOptions = {},
    idempotencyKey?: string,
  ): Promise<CloseSummary> {
    return this.#request<{ result: CloseSummary }>("DELETE", this.#path("/positions"), {
      query: {
        symbol: options.symbol,
        filter: options.filter,
        percent: options.percent === undefined ? undefined : String(options.percent),
      },
      idempotencyKey: idempotencyKey ?? crypto.randomUUID(),
      ws: { method: "positions.closeAll", params: { accountId: this.#id, ...options } },
    }).then((r) => r.result);
  }

  /** `closePositions({ symbol })`: close everything, or everything on one symbol. */
  closeAll(symbol?: string, idempotencyKey?: string): Promise<CloseSummary> {
    return this.closePositions({ ...(symbol !== undefined ? { symbol } : {}), filter: "all" }, idempotencyKey);
  }

  /** Close only the positions in profit. */
  closeProfitable(symbol?: string, idempotencyKey?: string): Promise<CloseSummary> {
    return this.closePositions({ ...(symbol !== undefined ? { symbol } : {}), filter: "profitable" }, idempotencyKey);
  }

  /** Close only the positions at a loss. */
  closeLosing(symbol?: string, idempotencyKey?: string): Promise<CloseSummary> {
    return this.closePositions({ ...(symbol !== undefined ? { symbol } : {}), filter: "losing" }, idempotencyKey);
  }
}
