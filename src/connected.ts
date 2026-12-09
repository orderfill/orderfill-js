/**
 * What `client.connect()` returns: one trading account, ready to trade, with its live
 * feeds. Spec §10.
 *
 *   const account = await client.connect({ login, password, server });
 *   await account.placeOrder({ symbol: "EURUSD", side: "buy", volume: 0.01 });
 *   for await (const tick of account.ticks("EURUSD")) console.log(tick.bid);
 *
 * Every feed rides the client's one socket, which reconnects and resubscribes by
 * itself; a feed only ends when you stop it or the account cannot trade any more.
 */
import { AccountHandle, type Requester } from "./account.js";
import type { OrderFillStream, StreamName, WatchParams } from "./stream.js";
import type { Account, AccountSnapshot, Execution, Order, Position, Quote } from "./types.js";

/** What a connected account is doing (spec §10.4). */
export type AccountState = "connecting" | "ready" | "degraded" | "reconnecting" | "stale" | "failed";

export interface TickOptions {
  /** Keep only the newest tick while you are busy (default). False keeps every one, up to 1 000. */
  readonly latest?: boolean;
  /** Throttle: at most one update per this many ms. */
  readonly intervalMs?: number;
}

/** What one feed delivers per update: a tick, the whole open set, a fill, a balance. */
export interface FeedItems {
  readonly ticks: Quote;
  readonly positions: readonly Position[];
  readonly orders: readonly Order[];
  readonly executions: Execution;
  readonly account: AccountSnapshot;
}

export type FeedName = Exclude<StreamName, "ticks">;

/** What the connected account needs from the client that made it. */
export interface Connection {
  readonly stream: () => OrderFillStream;
  readonly staleAfterMs: number;
  readonly forget: (account: ConnectedAccount) => void;
}

const BUFFER_LIMIT = 1_000;

/**
 * One live stream. Read it with `for await`, or with `.on(item => …)`, or both.
 * Created started: the subscription is under way as soon as you have the feed.
 */
export class Feed<T> implements AsyncIterable<T> {
  readonly #listeners = new Set<(item: T) => void>();
  readonly #stateListeners = new Set<(state: "live" | "stale" | "ended", reason?: string) => void>();
  readonly #errorListeners = new Set<(error: unknown) => void>();
  readonly #queue: T[] = [];
  readonly #waiters: { resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void }[] = [];
  readonly #latest: boolean;
  #ended = false;
  #failure: unknown = null;
  #stop: (() => Promise<void>) | null = null;
  #onStop: () => void;
  /** Resolves once subscribed; rejects if subscribing failed. */
  readonly ready: Promise<void>;

  constructor(
    start: (deliver: (items: readonly T[]) => void, end: (reason: string) => void) => Promise<() => Promise<void>>,
    options: { latest: boolean; onStop: () => void },
  ) {
    this.#latest = options.latest;
    this.#onStop = options.onStop;
    this.ready = start(
      (items) => this.#deliver(items),
      (reason) => this.#finish(reason),
    ).then(
      (stop) => {
        if (this.#ended) void stop().catch(() => {});
        else this.#stop = stop;
      },
      (error: unknown) => {
        this.#failure = error;
        this.#emitError(error);
        this.#finish("failed");
        throw error;
      },
    );
    this.ready.catch(() => {}); // surfaced through the iterator and on("error")
  }

  /** Each update. Returns the feed, so calls chain. */
  on(listener: (item: T) => void): this;
  /** `live` again after a silence, `stale` while silent too long, `ended` when it stops. */
  on(event: "state", listener: (state: "live" | "stale" | "ended", reason?: string) => void): this;
  /** A listener threw, or the feed could not start. */
  on(event: "error", listener: (error: unknown) => void): this;
  on(a: unknown, b?: unknown): this {
    if (a === "state") this.#stateListeners.add(b as never);
    else if (a === "error") this.#errorListeners.add(b as never);
    else this.#listeners.add(a as (item: T) => void);
    return this;
  }

  /** Stop the feed. A loop over it ends. */
  async stop(): Promise<void> {
    if (this.#ended) return;
    this.#finish("stopped");
    await this.#stop?.().catch(() => {});
  }

  get ended(): boolean {
    return this.#ended;
  }

  /** @internal */
  state(state: "live" | "stale"): void {
    for (const listener of this.#stateListeners) this.#safely(() => listener(state));
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.#queue.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.#ended) {
          return this.#failure !== null ? Promise.reject(this.#failure) : Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
      },
      return: async () => {
        await this.stop();
        return { value: undefined, done: true };
      },
    };
  }

  #deliver(items: readonly T[]): void {
    if (this.#ended) return;
    for (const item of items) {
      for (const listener of this.#listeners) this.#safely(() => listener(item));
      const waiter = this.#waiters.shift();
      if (waiter !== undefined) {
        waiter.resolve({ value: item, done: false });
      } else if (this.#latest) {
        this.#queue.splice(0, this.#queue.length, item);
      } else {
        this.#queue.push(item);
        if (this.#queue.length > BUFFER_LIMIT) this.#queue.shift();
      }
    }
  }

  #finish(reason: string): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#onStop();
    for (const waiter of this.#waiters.splice(0)) {
      if (this.#failure !== null) waiter.reject(this.#failure);
      else waiter.resolve({ value: undefined, done: true });
    }
    for (const listener of this.#stateListeners) this.#safely(() => listener("ended", reason));
  }

  #emitError(error: unknown): void {
    if (this.#errorListeners.size === 0 && this.#failure === null) {
      console.error("orderfill: a feed listener threw", error);
    }
    for (const listener of this.#errorListeners) {
      try {
        listener(error);
      } catch {
        // nothing left to tell
      }
    }
  }

  #safely(run: () => void): void {
    try {
      run();
    } catch (error) {
      this.#emitError(error);
    }
  }
}

/** One trading account, connected: every account call, its live feeds, and its state. */
export class ConnectedAccount extends AccountHandle {
  /** The account as stored: login, server, label, status. Re-read once the login completes. */
  account: Account;
  /** Set when the account was saved but cannot connect yet; show it to whoever is waiting. */
  readonly notice: string | null;
  /** False when this login was already connected, and this is the same account again. */
  readonly created: boolean;
  readonly #connection: Connection;
  readonly #feeds = new Set<Feed<unknown>>();
  readonly #stateListeners = new Set<(state: AccountState) => void>();
  #state: AccountState = "connecting";
  #engineState = "READY";

  /** @internal Made by `client.connect()`. */
  constructor(
    request: Requester,
    connection: Connection,
    added: { account: Account; notice: string | null; created: boolean },
  ) {
    super(added.account.id, request);
    this.account = added.account;
    this.notice = added.notice;
    this.created = added.created;
    this.#connection = connection;
  }

  /** The account's state now. Changes arrive on `on("state")`. */
  get state(): AccountState {
    return this.#state;
  }

  /** `connecting`, `ready`, `degraded`, `reconnecting`, `stale` or `failed` (spec §10.4). */
  on(event: "state", listener: (state: AccountState) => void): this {
    if (event === "state") this.#stateListeners.add(listener);
    return this;
  }

  /** Live prices for one symbol, canonical or the broker's own name. */
  ticks(symbol: string, options: TickOptions = {}): Feed<Quote> {
    return this.#feed("ticks", { symbol, ...(options.intervalMs ? { intervalMs: options.intervalMs } : {}) }, options.latest ?? true);
  }

  /** Live positions, orders, fills or balance. Positions and orders arrive as the whole set. */
  stream<N extends FeedName>(name: N, options: { intervalMs?: number } = {}): Feed<FeedItems[N]> {
    return this.#feed(name, options.intervalMs ? { intervalMs: options.intervalMs } : {}, false) as Feed<FeedItems[N]>;
  }

  /** Stop this account's feeds. The account stays connected on OrderFill's side. */
  async close(): Promise<void> {
    await Promise.all([...this.#feeds].map((feed) => feed.stop()));
    this.#connection.forget(this);
  }

  /** @internal The socket went down (reconnecting) or came back (ready). */
  socketState(up: boolean): void {
    this.#setState(!up ? "reconnecting" : this.#fromEngine());
  }

  /** @internal The engine session behind this account changed state. */
  engineState(state: string): void {
    this.#engineState = state;
    this.#setState(this.#fromEngine());
  }

  /** @internal connect() finished waiting. */
  markReady(): void {
    this.#setState("ready");
  }

  /** @internal */
  setConnecting(): void {
    this.#setState("connecting");
  }

  #fromEngine(): AccountState {
    if (this.#engineState === "FAILED" || this.#engineState === "EVICTED") return "failed";
    if (this.#engineState === "READY") return "ready";
    return "degraded";
  }

  #setState(state: AccountState): void {
    if (state === this.#state) return;
    this.#state = state;
    for (const listener of this.#stateListeners) {
      try {
        listener(state);
      } catch (error) {
        console.error("orderfill: a state listener threw", error);
      }
    }
  }

  #feed<T>(name: StreamName, params: WatchParams, latest: boolean): Feed<T> {
    const stream = this.#connection.stream();
    const staleAfterMs = name === "ticks" ? this.#connection.staleAfterMs : 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stale = false;
    let lastFill = 0;
    const seen = new Set<string>();

    const feed: Feed<T> = new Feed<T>(
      async (deliver, end) => {
        await Promise.resolve(); // `feed` exists from here on
        const push = (items: readonly unknown[]): void => {
          arm();
          if (stale) {
            stale = false;
            feed.state("live");
            if (this.#state === "stale") this.#setState(this.#fromEngine());
          }
          if (name === "executions") {
            const fresh = (items as Execution[]).filter((e) => !seen.has(e.id));
            for (const e of fresh) {
              seen.add(e.id);
              lastFill = Math.max(lastFill, e.at);
            }
            if (seen.size > 5_000) seen.clear();
            deliver(fresh as unknown as T[]);
            return;
          }
          // Positions and orders are one update per batch (the batch IS the open set).
          deliver((name === "positions" || name === "orders" ? [items] : items) as T[]);
        };
        // A silent tick feed while the account is up is resubscribed, once per window.
        const arm = (): void => {
          if (staleAfterMs <= 0 || feed.ended) return;
          if (timer !== null) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = null;
            if (feed.ended) return;
            if (this.#state === "ready" || this.#state === "stale") {
              stale = true;
              feed.state("stale");
              this.#setState("stale");
              void stream.resubscribe(this.id, name, params).catch(() => {});
            }
            arm();
          }, staleAfterMs);
        };
        const restored = (): void => {
          arm();
          // Fills while the connection was down were never pushed: read them.
          if (name === "executions") {
            void this.executions({ from: lastFill > 0 ? lastFill : Date.now() - 3_600_000 })
              .then((missed) => push(missed))
              .catch(() => {});
          }
        };
        arm();
        return stream.watch(this.id, name, push, params, { onEnd: end, onRestored: restored });
      },
      {
        latest,
        onStop: () => {
          if (timer !== null) clearTimeout(timer);
          this.#feeds.delete(feed as Feed<unknown>);
        },
      },
    );
    this.#feeds.add(feed as Feed<unknown>);
    return feed;
  }
}
