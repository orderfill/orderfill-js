/**
 * Live updates over one WebSocket.
 *
 * Separate from `OrderFill` on purpose: a REST client should not pull a socket and a
 * reconnect loop into a process that only ever places an order. Import this when you
 * want to watch an account.
 *
 * Reconnects forever with capped jittered backoff, and re-subscribes to everything
 * it was watching. "Forever" is deliberate — the alternative is a bot that silently
 * stops seeing its own fills after a network blip, which is worse than one that keeps
 * trying and logs.
 */
import { OrderFillError } from "./errors.js";

export type StreamName = "positions" | "orders" | "executions" | "account" | "ticks";

/** `ticks` needs a symbol; `intervalMs` throttles a stream that supports it. */
export interface WatchParams {
  readonly symbol?: string;
  readonly intervalMs?: number;
}

export interface StreamOptions {
  readonly token: string;
  /** Defaults to the hosted API's socket. */
  readonly url?: string;
  /** Called on every reconnect attempt, so a caller can log or alert. */
  readonly onStatus?: (status: StreamStatus) => void;
  /**
   * The engine session behind a watched account changed state: `DEGRADED` while it
   * reconnects to the broker, `READY` when it's back, `FAILED` if it gave up. Lets a
   * caller tell "no ticks because the market is quiet" from "no ticks because the
   * account is down".
   */
  readonly onAccountState?: (accountId: string, state: string) => void;
  /**
   * Reconnect when nothing at all (not even the server's heartbeat, every 20 s) has
   * arrived for this long: the socket is half-open after a network drop. Default
   * 60 000; 0 turns it off.
   */
  readonly idleTimeoutMs?: number;
  /** A call over the socket (subscribe, any `call`) fails with `timeout` after this long. Default 60 000. */
  readonly callTimeoutMs?: number;
  /** A listener threw. The connection carries on; without this the error is logged. */
  readonly onError?: (error: unknown) => void;
  /**
   * Defaults to the global. Node has one from version 22; on Node 20 and 21 pass
   * the `ws` package's: `new OrderFillStream({ token, WebSocket: (await import("ws")).WebSocket })`.
   */
  readonly WebSocket?: typeof WebSocket;
}

export type StreamStatus =
  | { readonly state: "connecting"; readonly attempt: number }
  | { readonly state: "ready"; readonly canTrade: boolean }
  | { readonly state: "rejected"; readonly message: string }
  | { readonly state: "closed"; readonly willRetry: boolean };

export type Listener = (items: readonly unknown[]) => void;

export interface WatchOptions {
  /**
   * The stream ended for good: the account was removed, its login was refused, or
   * the subscription was cancelled. Anything temporary (a dropped connection, an
   * engine restart) is restored by itself and never ends a watch.
   */
  readonly onEnd?: (reason: string) => void;
  /** Subscribed again after a reconnect: whatever happened while it was down was not seen. */
  readonly onRestored?: () => void;
}

const DEFAULT_URL = "wss://api.orderfill.trade/v1/ws";
/** Full jitter from 0.5 s, doubling to a 30 s cap (spec §10.3). */
const backoffMs = (attempt: number): number =>
  Math.min(30_000, Math.round(Math.random() * 500 * 2 ** Math.min(attempt, 6)));

/** Errors no retry will fix: the watch ends (spec §10.3). */
const FINAL_CODES = new Set(["not_found", "forbidden", "unauthorized", "login_failed", "bad_request"]);

interface Pending {
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Watcher {
  readonly listener: Listener;
  readonly onEnd?: (reason: string) => void;
  readonly onRestored?: () => void;
}

interface Watch {
  readonly accountId: string;
  readonly stream: StreamName;
  readonly params: WatchParams;
  readonly watchers: Set<Watcher>;
}

const closedError = () => new OrderFillError({ code: "closed", message: "The client was closed", status: 0 });

export class OrderFillStream {
  readonly #token: string;
  readonly #url: string;
  readonly #onStatus: (status: StreamStatus) => void;
  readonly #onError: (error: unknown) => void;
  readonly #WebSocket: typeof WebSocket;

  #socket: WebSocket | null = null;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  /** What we are watching, so a reconnect can restore it without the caller asking. */
  #watching = new Map<string, Watch>();
  readonly #onAccountState: (accountId: string, state: string) => void;
  readonly #idleTimeoutMs: number;
  readonly #callTimeoutMs: number;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** The pending reconnect, so close() can cancel it (it used to fire and reopen anyway). */
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #attempt = 0;
  /** close() was called: nothing reopens. */
  #closed = false;
  /** The token was refused: no automatic retries, but an explicit open() may try again. */
  #rejected = false;
  #ready: Promise<void> | null = null;
  #isReady = false;
  /** Restoring subscriptions is for reconnects; on the first connect, watch() is subscribing already. */
  #connectedBefore = false;

  constructor(options: StreamOptions) {
    this.#token = options.token;
    this.#url = options.url ?? DEFAULT_URL;
    this.#onStatus = options.onStatus ?? (() => {});
    this.#onAccountState = options.onAccountState ?? (() => {});
    this.#onError = options.onError ?? ((error) => console.error("orderfill: a stream listener threw", error));
    this.#idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
    this.#callTimeoutMs = options.callTimeoutMs ?? 60_000;
    const Socket = options.WebSocket ?? globalThis.WebSocket;
    if (Socket === undefined) {
      throw new OrderFillError({
        code: "bad_request",
        message: "No WebSocket in this runtime (Node before 22). Pass one: { WebSocket } from the `ws` package.",
        status: 0,
      });
    }
    this.#WebSocket = Socket;
  }

  /** Open the socket, or return the open one. Safe to call repeatedly. */
  async open(): Promise<void> {
    if (this.#closed) throw closedError();
    this.#rejected = false;
    this.#ready ??= this.#open();
    return this.#ready;
  }

  #open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.#attempt += 1;
      this.#onStatus({ state: "connecting", attempt: this.#attempt });

      // The token goes in the first message, never the URL: URLs end up in proxy logs,
      // and a browser can't set headers on a WebSocket, so this works in both places.
      const socket = new this.#WebSocket(this.#url);
      this.#socket = socket;
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ jsonrpc: "2.0", method: "auth", params: { token: this.#token } }));
      });
      let settled = false;
      // Hearing nothing at all means the socket is dead without knowing it; close it so
      // the reconnect below runs. The server sends a heartbeat, so a quiet market still counts.
      const resetIdle = (): void => {
        if (this.#idleTimer !== null) clearTimeout(this.#idleTimer);
        if (this.#idleTimeoutMs > 0) {
          this.#idleTimer = setTimeout(() => socket.close(4000, "idle"), this.#idleTimeoutMs);
        }
      };
      resetIdle();

      socket.addEventListener("message", (event: MessageEvent) => {
        resetIdle();
        let frame: any;
        try {
          frame = JSON.parse(String(event.data));
        } catch {
          return;
        }

        if (frame.method === "connection.ready") {
          this.#attempt = 0;
          this.#isReady = true;
          this.#onStatus({ state: "ready", canTrade: Boolean(frame.params?.canTrade) });
          settled = true;
          resolve();
          if (this.#connectedBefore) {
            for (const key of [...this.#watching.keys()]) void this.#restore(key, 0);
          }
          this.#connectedBefore = true;
          return;
        }
        if (frame.method === "connection.rejected") {
          const message = String(frame.params?.message ?? "Not authenticated");
          this.#onStatus({ state: "rejected", message });
          // A bad token will not fix itself, so stop retrying and say why.
          this.#rejected = true;
          settled = true;
          reject(new OrderFillError({ code: "unauthorized", message, status: 401 }));
          return;
        }
        if (frame.method === "stream.data") {
          const watch = this.#watching.get(String(frame.params?.subscription ?? ""));
          for (const watcher of watch?.watchers ?? []) {
            this.#safely(() => watcher.listener(frame.params?.items ?? []));
          }
          return;
        }
        if (frame.method === "stream.end") {
          this.#ended(String(frame.params?.subscription ?? ""), String(frame.params?.reason ?? "ended"));
          return;
        }
        if (frame.method === "account.status") {
          const { accountId, state } = frame.params ?? {};
          this.#safely(() => this.#onAccountState(String(accountId ?? ""), String(state ?? "")));
          return;
        }

        if (typeof frame.id === "number") {
          const waiting = this.#pending.get(frame.id);
          this.#pending.delete(frame.id);
          if (waiting === undefined) {
            return;
          }
          if (waiting.timer !== null) clearTimeout(waiting.timer);
          if (frame.error !== undefined) {
            waiting.reject(
              new OrderFillError({
                code: frame.error.data?.error ?? "internal",
                message: String(frame.error.message ?? "Call failed"),
                status: Number(frame.error.data?.status ?? 0),
                details: frame.error.data?.details,
              }),
            );
            return;
          }
          waiting.resolve(frame.result);
        }
      });

      socket.addEventListener("close", () => {
        if (this.#socket !== socket) return; // an older socket, already replaced
        if (this.#idleTimer !== null) clearTimeout(this.#idleTimer);
        this.#idleTimer = null;
        this.#socket = null;
        this.#ready = null;
        this.#isReady = false;
        // Anything in flight cannot be answered now. Rejecting is honest; leaving
        // them pending would hang the caller until their own timeout.
        for (const waiting of this.#pending.values()) {
          if (waiting.timer !== null) clearTimeout(waiting.timer);
          waiting.reject(new OrderFillError({ code: "network", message: "Connection closed", status: 0 }));
        }
        this.#pending.clear();

        const willRetry = !this.#closed && !this.#rejected;
        this.#onStatus({ state: "closed", willRetry });
        if (!settled) {
          settled = true;
          reject(new OrderFillError({ code: "network", message: "Could not connect", status: 0 }));
        }
        if (willRetry) {
          this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            if (!this.#closed) void this.open().catch(() => {});
          }, backoffMs(this.#attempt));
        }
      });

      socket.addEventListener("error", () => {
        // `close` always follows, and it carries the retry decision. Handling both
        // would schedule two reconnects for one failure.
      });
    });
  }

  /**
   * Subscribe one watch again after a reconnect. A failure that a retry can fix is
   * retried on the reconnect schedule; only a final one ends the watch. (Ending on
   * any failure turned a slow engine restart into a watch that never came back.)
   */
  async #restore(key: string, attempt: number): Promise<void> {
    const watch = this.#watching.get(key);
    if (watch === undefined || this.#closed) return;
    try {
      await this.#call("subscribe", { accountId: watch.accountId, stream: watch.stream, params: watch.params });
      for (const watcher of watch.watchers) this.#safely(() => watcher.onRestored?.());
    } catch (error) {
      if (error instanceof OrderFillError && FINAL_CODES.has(error.code)) {
        this.#ended(key, error.code);
        return;
      }
      if (error instanceof OrderFillError && error.code === "network") {
        return; // the socket dropped again; its reconnect restores everything
      }
      setTimeout(() => void this.#restore(key, attempt + 1), backoffMs(attempt + 1));
    }
  }

  #ended(key: string, reason: string): void {
    const watch = this.#watching.get(key);
    if (watch === undefined) return;
    this.#watching.delete(key);
    for (const watcher of watch.watchers) this.#safely(() => watcher.onEnd?.(reason));
  }

  /** A listener's exception is the listener's problem, not the connection's. */
  #safely(run: () => void): void {
    try {
      run();
    } catch (error) {
      this.#onError(error);
    }
  }

  async #call(method: string, params: Record<string, unknown>): Promise<any> {
    await this.open();
    const socket = this.#socket;
    if (socket === null) {
      throw new OrderFillError({ code: "network", message: "Not connected", status: 0 });
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        this.#callTimeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new OrderFillError({ code: "timeout", message: `${method} had no answer`, status: 0 }));
            }, this.#callTimeoutMs)
          : null;
      this.#pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /**
   * Watch one stream on one account. Returns a function that stops it.
   *
   * The listener is registered before the subscribe call returns, so an update that
   * arrives in that window is not dropped. Watching the same stream twice shares one
   * subscription; each stop function stops only its own watch.
   */
  async watch(
    accountId: string,
    stream: StreamName,
    listener: Listener,
    params: WatchParams = {},
    options: WatchOptions = {},
  ): Promise<() => Promise<void>> {
    if (stream === "ticks" && params.symbol === undefined) {
      throw new OrderFillError({ code: "bad_request", message: "the ticks stream needs params.symbol", status: 400 });
    }
    // The server names a subscription the same way, so updates route back here
    // and one socket can watch XAUUSD and EURUSD ticks side by side.
    const key = params.symbol === undefined ? `${accountId}:${stream}` : `${accountId}:${stream}:${params.symbol}`;
    const watcher: Watcher = { listener, ...options };
    const existing = this.#watching.get(key);
    if (existing !== undefined) {
      existing.watchers.add(watcher);
    } else {
      this.#watching.set(key, { accountId, stream, params, watchers: new Set([watcher]) });
      try {
        await this.#call("subscribe", { accountId, stream, params });
      } catch (error) {
        this.#watching.delete(key);
        throw error;
      }
    }
    return async () => {
      const watch = this.#watching.get(key);
      if (watch === undefined || !watch.watchers.delete(watcher) || watch.watchers.size > 0) return;
      this.#watching.delete(key);
      if (this.#socket !== null) await this.#call("unsubscribe", { subscription: key }).catch(() => {});
    };
  }

  /**
   * Subscribe a live watch again from scratch (a tick feed gone silent while its account
   * is up). Its watchers stay; the server's first batch after it is the current state.
   */
  async resubscribe(accountId: string, stream: StreamName, params: WatchParams = {}): Promise<void> {
    const key = params.symbol === undefined ? `${accountId}:${stream}` : `${accountId}:${stream}:${params.symbol}`;
    if (!this.#watching.has(key)) return;
    await this.#call("unsubscribe", { subscription: key }).catch(() => {});
    await this.#call("subscribe", { accountId, stream, params });
  }

  /** Connected and authenticated right now: a call would go straight out. */
  get isOpen(): boolean {
    return this.#socket !== null && this.#isReady;
  }

  /** Any JSON-RPC method the socket exposes, for when you want one round trip. */
  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.#call(method, params);
  }

  /** Stop, and stop reconnecting: a pending reconnect is cancelled too. */
  close(): void {
    this.#closed = true;
    if (this.#idleTimer !== null) clearTimeout(this.#idleTimer);
    if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
    this.#idleTimer = null;
    this.#reconnectTimer = null;
    this.#watching.clear();
    const socket = this.#socket;
    this.#socket = null;
    this.#ready = null;
    this.#isReady = false;
    socket?.close();
    for (const waiting of this.#pending.values()) {
      if (waiting.timer !== null) clearTimeout(waiting.timer);
      waiting.reject(closedError());
    }
    this.#pending.clear();
  }
}
