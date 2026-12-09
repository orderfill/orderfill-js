/**
 * The OrderFill client. No dependencies — `fetch` and `crypto` are enough.
 *
 * The feature this library exists for is one line:
 *
 *   await client.account(id).placeOrder({ symbol: "XAUUSD", side: "buy", volume: 0.1 })
 *
 * That works on Exness (where the symbol is XAUUSDm), on Deriv, and on a broker
 * neither of us has heard of, because the translation happens server-side against
 * the symbol list your account actually has. You never write a suffix.
 */
import { OrderFillError, type ErrorCode } from "./errors.js";
import { AccountHandle, type Requester } from "./account.js";
import { ConnectedAccount } from "./connected.js";
import { OrderFillStream } from "./stream.js";
import type {
  Copy,
  CopyEvent,
  Group,
  GroupAccountChanges,
  GroupChanges,
  NewGroupInput,
  WebhookDelivery,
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
  CloseFilter,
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
  Team,
  TeamMembership,
  TimeRange,
} from "./types.js";

/**
 * Just enough of `fetch` to make a request. Narrower than `typeof fetch` on
 * purpose: that type carries runtime-specific extras (Bun adds `preconnect`), and
 * depending on them would stop this library working in Node, the browser and
 * Cloudflare Workers alike.
 */
export type Fetcher = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<Response>;

export interface ClientOptions {
  /** `of_live_...` for a machine, or an access token for a signed-in user. */
  readonly token: string;
  /** Defaults to the hosted API. Point it at your own deployment if you run one. */
  readonly baseUrl?: string;
  /**
   * How many times to retry a request that failed in a way retrying can fix
   * (429, 5xx, a dropped connection). Order placement is only retried when the
   * request carries an idempotency key, which this client always sets.
   */
  readonly maxRetries?: number;
  /**
   * Give up on one attempt after this long, then retry like any network error.
   * Without it a request in flight when the network dies can hang forever. Default
   * 60 000 (opening a cold account can take ~40 s); 0 turns it off.
   */
  readonly timeoutMs?: number;
  readonly fetch?: Fetcher;
  /** The socket for live feeds. Defaults to `baseUrl` with http→ws, plus `/ws`. */
  readonly streamUrl?: string;
  /**
   * Resubscribe a tick feed that has delivered nothing for this long while its account
   * is up. Default 60 000; 0 turns it off. (A quiet market at the weekend is normal.)
   */
  readonly staleAfterMs?: number;
  /**
   * How a connected account sends trading calls. `"auto"` (default): over the open
   * socket, which is the faster door, and over REST when the socket is not open or
   * drops mid-call (the same idempotency key either way, so never twice). `"rest"`:
   * always REST.
   */
  readonly transport?: "auto" | "rest";
  /** For Node before 22: the `ws` package's WebSocket. */
  readonly WebSocket?: typeof WebSocket;
}

const DEFAULT_BASE_URL = "https://api.orderfill.trade/v1";

/** Full jitter: retries from many clients spread out instead of synchronising. */
const backoffMs = (attempt: number): number =>
  Math.min(8000, Math.round(Math.random() * 250 * 2 ** attempt));

/** Seconds, as the server sends it on a 429. Null when absent or unreadable. */
const retryAfterMs = (response: Response): number | null => {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
};

/** Query strings take Unix milliseconds or ISO 8601; a Date becomes the latter. */
const instant = (value: Instant | undefined): string | undefined =>
  value === undefined ? undefined : value instanceof Date ? value.toISOString() : String(value);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class OrderFill {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;
  readonly #fetch: Fetcher;
  readonly #options: ClientOptions;
  /** One socket for every connected account's feeds, opened by the first feed. */
  #stream: OrderFillStream | null = null;
  readonly #connected = new Set<ConnectedAccount>();
  #closed = false;

  constructor(options: ClientOptions) {
    this.#token = options.token;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.#maxRetries = options.maxRetries ?? 2;
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#options = options;
  }

  #socket(): OrderFillStream {
    if (this.#closed) {
      throw new OrderFillError({ code: "closed", message: "The client was closed", status: 0 });
    }
    this.#stream ??= new OrderFillStream({
      token: this.#token,
      url: this.#options.streamUrl ?? `${this.#baseUrl.replace(/^http/, "ws")}/ws`,
      callTimeoutMs: this.#timeoutMs,
      ...(this.#options.WebSocket !== undefined ? { WebSocket: this.#options.WebSocket } : {}),
      onStatus: (status) => {
        if (status.state === "ready" || status.state === "closed") {
          for (const account of this.#connected) account.socketState(status.state === "ready");
        }
      },
      onAccountState: (accountId, state) => {
        for (const account of this.#connected) if (account.id === accountId) account.engineState(state);
      },
    });
    return this.#stream;
  }

  async #request<T>(
    method: string,
    path: string,
    init: { body?: unknown; idempotencyKey?: string; query?: Record<string, string | undefined> } = {},
  ): Promise<T> {
    const url = new URL(`${this.#baseUrl}${path}`);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, value);
      }
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
      accept: "application/json",
    };
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (init.idempotencyKey !== undefined) {
      headers["idempotency-key"] = init.idempotencyKey;
    }

    let lastError: OrderFillError | null = null;
    let wait: number | null = null;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      if (attempt > 0) {
        // The server's Retry-After beats our own guess when it gives one.
        await sleep(wait ?? backoffMs(attempt));
      }
      try {
        const response = await this.#fetch(url.toString(), {
          method,
          headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          ...(this.#timeoutMs > 0 ? { signal: AbortSignal.timeout(this.#timeoutMs) } : {}),
        });

        if (response.ok) {
          return (await response.json()) as T;
        }

        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
          details?: unknown;
          requestId?: string;
        };
        wait = retryAfterMs(response);
        lastError = new OrderFillError({
          code: (body.error as ErrorCode | undefined) ?? "internal",
          message: body.message ?? `HTTP ${response.status}`,
          status: response.status,
          details: body.details,
          requestId: body.requestId ?? response.headers.get("x-request-id"),
        });
      } catch (cause) {
        lastError = new OrderFillError({
          code: "network",
          message: `Could not reach OrderFill: ${String(cause)}`,
          status: 0,
        });
      }

      if (!lastError.retryable) {
        throw lastError;
      }
    }
    throw lastError ?? new OrderFillError({ code: "internal", message: "unreachable", status: 0 });
  }

  // ── brokers and servers ───────────────────────────────────────────────────

  readonly brokers = {
    /** Search by brand name. Popular, tested brokers come first. */
    list: (query?: string): Promise<readonly Broker[]> =>
      this.#request<{ brokers: Broker[] }>("GET", "/brokers", {
        query: { q: query },
      }).then((r) => r.brokers),

    /** The servers under one broker, for a dropdown. */
    servers: (slug: string): Promise<readonly BrokerServer[]> =>
      this.#request<{ servers: BrokerServer[] }>(
        "GET",
        `/brokers/${encodeURIComponent(slug)}/servers`,
      ).then((r) => r.servers),

    /**
     * Which broker a server name belongs to, for when a user pastes
     * "Exness-MT5Trial9" instead of picking from the list. `broker` is null when
     * we have not catalogued them — which is not a refusal, just a "tell us who
     * they are and we will add them".
     */
    resolve: (server: string): Promise<{ broker: Broker | null; servers: readonly BrokerServer[] }> =>
      this.#request("POST", "/brokers/resolve", { body: { server } }),
  };

  // ── accounts ──────────────────────────────────────────────────────────────

  /**
   * Connect a trading account and wait until it can trade (spec §10.1).
   *
   *   const account = await client.connect({ login, password, server });
   *
   * The same login again is the same account: nothing is duplicated, and a changed
   * password is saved. Only `login`, `password` and `server` are needed. Waits until
   * the broker has logged the account in (a cold start takes ~20-40 s), and fails at
   * once with `login_failed` if the broker refuses it. `wait: false` skips the wait.
   */
  async connect(input: ConnectInput): Promise<ConnectedAccount> {
    const { wait = true, timeoutMs = 120_000, ...body } = input;
    const added = await this.addAccount(body);
    const viaRest: Requester = (method, path, init) => this.#request(method, path, init);
    const request: Requester = async <T>(method: string, path: string, init?: Parameters<Requester>[2]): Promise<T> => {
      const stream = this.#stream;
      if (init?.ws !== undefined && stream?.isOpen === true) {
        try {
          return (await stream.call(init.ws.method, { ...init.ws.params, idempotencyKey: init.idempotencyKey })) as T;
        } catch (error) {
          // The socket dropped, timed out, or the server asked us to back off: REST
          // carries the same key, so this is the same request, not a second order.
          const sameRequestOverRest = error instanceof OrderFillError && (error.retryable || error.code === "closed");
          if (!sameRequestOverRest) throw error;
        }
      }
      return viaRest<T>(method, path, init);
    };
    if (this.#options.transport !== "rest") {
      // Opened now, so the first order already has it. A failure here is not the
      // caller's problem: orders go over REST until the socket is up.
      // Inside the promise: on Node before 22 without `ws`, building the socket throws.
      void Promise.resolve().then(() => this.#socket().open()).catch(() => {});
    }
    const account = new ConnectedAccount(this.#options.transport === "rest" ? viaRest : request, {
      stream: () => this.#socket(),
      staleAfterMs: this.#options.staleAfterMs ?? 60_000,
      forget: (a) => void this.#connected.delete(a),
    }, added);
    this.#connected.add(account);
    if (!wait) return account;

    const deadline = Date.now() + timeoutMs;
    // The last thing the platform said while we waited, for the timeout's message.
    let lastSaid: string | undefined;
    for (;;) {
      try {
        if ((await account.health()).connected) break;
      } catch (error) {
        // Worth waiting for: a session opening elsewhere, a retryable hiccup, or a server
        // the platform says it is still searching for. A server it could not find, or one
        // added under the wrong platform, will not get better by waiting: say so now.
        const waitable =
          error instanceof OrderFillError &&
          (error.retryable ||
            error.code === "conflict" ||
            (error.code === "server_unknown" && (error.details as { searching?: boolean } | undefined)?.searching === true));
        if (!waitable) {
          this.#connected.delete(account);
          throw error;
        }
        lastSaid = (error as OrderFillError).message;
      }
      if (Date.now() >= deadline) {
        this.#connected.delete(account);
        throw new OrderFillError({
          code: "timeout",
          message: `${body.login} on ${body.server} did not connect within ${Math.round(timeoutMs / 1000)} s`,
          status: 0,
          details: {
            accountId: account.id,
            hint: lastSaid ?? "The account did not report as connected in time. Check its status in the dashboard.",
          },
        });
      }
      await sleep(Math.min(2_000, Math.max(0, deadline - Date.now())));
    }
    // The login fills in what only the broker knows (an empty label becomes the account's
    // name), so hand back the account as it is now. A failed re-read keeps what we have.
    account.account = await account.get().catch(() => account.account);
    account.markReady();
    return account;
  }

  /**
   * Save a trading account without waiting for it to log in (spec §3.2). The same
   * login again returns the existing account (`created: false`). Check `notice`: a
   * non-null value means it was accepted but cannot connect yet.
   */
  addAccount(input: ConnectAccountInput): Promise<AddAccountResult> {
    return this.#request("POST", "/accounts", { body: input });
  }

  /** Stop every feed, close the socket, and cancel any pending reconnect. */
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#connected].map((account) => account.close()));
    this.#stream?.close();
    this.#stream = null;
  }

  accounts(): Promise<readonly Account[]> {
    return this.#request<{ accounts: Account[] }>("GET", "/accounts").then((r) => r.accounts);
  }

  /** An account by id. Nothing is fetched until you call a method on it. */

  account(id: string): AccountHandle {
    return new AccountHandle(id, (method, path, init) => this.#request(method, path, init));
  }

  // ── groups ────────────────────────────────────────────────────────────────

  /** Every group: TradingView groups (one URL, many accounts) and copy groups (a master, copied). */
  groups(): Promise<readonly Group[]> {
    return this.#request<{ groups: Group[] }>("GET", "/groups").then((r) => r.groups);
  }

  group(id: string): Promise<Group> {
    return this.#request<{ group: Group }>("GET", `/groups/${encodeURIComponent(id)}`).then((r) => r.group);
  }

  /** A TradingView group gets its URL at once. A copy group starts copying new trades on the master at once. */
  createGroup(input: NewGroupInput): Promise<Group> {
    return this.#request<{ group: Group }>("POST", "/groups", { body: input }).then((r) => r.group);
  }

  /** Rename, pause (`state: "paused"`), practice mode, settings. What isn't sent is unchanged. */
  updateGroup(id: string, changes: GroupChanges): Promise<Group> {
    return this.#request<{ group: Group }>("PATCH", `/groups/${encodeURIComponent(id)}`, { body: changes }).then((r) => r.group);
  }

  /** The accounts stay connected and open trades stay open. */
  deleteGroup(id: string): Promise<void> {
    return this.#request("DELETE", `/groups/${encodeURIComponent(id)}`).then(() => undefined);
  }

  /** Add an account to a group, or change it there: switch it on or off, its lots, its daily loss limit. */
  setGroupAccount(groupId: string, accountId: string, changes: GroupAccountChanges = {}): Promise<Group> {
    return this.#request<{ group: Group }>("PUT", `/groups/${encodeURIComponent(groupId)}/accounts/${encodeURIComponent(accountId)}`, { body: changes }).then((r) => r.group);
  }

  removeGroupAccount(groupId: string, accountId: string): Promise<Group> {
    return this.#request<{ group: Group }>("DELETE", `/groups/${encodeURIComponent(groupId)}/accounts/${encodeURIComponent(accountId)}`).then((r) => r.group);
  }

  /** Copy from another account, from now on. Copies already open still close with the trade they copied. */
  setMaster(groupId: string, accountId: string): Promise<Group> {
    return this.#request<{ group: Group }>("PUT", `/groups/${encodeURIComponent(groupId)}/master`, { body: { accountId } }).then((r) => r.group);
  }

  /** A TradingView group's new URL. The old one stops working at once. */
  rotateGroupWebhook(groupId: string): Promise<Group> {
    return this.#request<{ group: Group }>("POST", `/groups/${encodeURIComponent(groupId)}/webhook/rotate`).then((r) => r.group);
  }

  /** A TradingView group's alerts: one row per alert per account. */
  groupDeliveries(groupId: string): Promise<readonly WebhookDelivery[]> {
    return this.#request<{ deliveries: WebhookDelivery[] }>("GET", `/groups/${encodeURIComponent(groupId)}/deliveries`).then((r) => r.deliveries);
  }

  /** A copy group's copies: each master trade per account, and what became of it. */
  copies(groupId: string): Promise<readonly Copy[]> {
    return this.#request<{ copies: Copy[] }>("GET", `/groups/${encodeURIComponent(groupId)}/copies`).then((r) => r.copies);
  }

  /** What a copy group did, newest first, in plain words. */
  copyEvents(groupId: string): Promise<readonly CopyEvent[]> {
    return this.#request<{ events: CopyEvent[] }>("GET", `/groups/${encodeURIComponent(groupId)}/events`).then((r) => r.events);
  }

  // ── keys and team ─────────────────────────────────────────────────────────

  readonly keys = {
    /** The returned `key` is shown exactly once. Store it before doing anything else. */
    create: (name: string, scope: KeyScope = "read"): Promise<MintedKey> =>
      this.#request<{ key: MintedKey }>("POST", "/keys", { body: { name, scope } }).then(
        (r) => r.key,
      ),
    list: (): Promise<readonly ApiKey[]> =>
      this.#request<{ keys: ApiKey[] }>("GET", "/keys").then((r) => r.keys),
    revoke: (id: string): Promise<void> =>
      this.#request<{ ok: boolean }>("DELETE", `/keys/${encodeURIComponent(id)}`).then(() => undefined),
  };

  readonly team = {
    get: (): Promise<Team> => this.#request("GET", "/team"),
    /** Every team you belong to. Pass one's id as `X-Org-Id` when signed in as a person. */
    mine: (): Promise<readonly TeamMembership[]> =>
      this.#request<{ teams: TeamMembership[] }>("GET", "/team/mine").then((r) => r.teams),
    invite: (email: string, role: "admin" | "member" | "viewer" = "member") =>
      this.#request<{ invite: { id: string; email: string; role: string; token: string } }>(
        "POST",
        "/team/invites",
        { body: { email, role } },
      ).then((r) => r.invite),
    revokeInvite: (inviteId: string) =>
      this.#request<{ ok: boolean }>("DELETE", `/team/invites/${encodeURIComponent(inviteId)}`).then(
        () => undefined,
      ),
    accept: (token: string) =>
      this.#request<{ team: { id: string; name: string } }>("POST", "/team/accept", {
        body: { token },
      }).then((r) => r.team),
    setRole: (userId: string, role: "admin" | "member" | "viewer") =>
      this.#request<{ ok: boolean }>("PUT", `/team/members/${encodeURIComponent(userId)}`, {
        body: { role },
      }).then(() => undefined),
    remove: (userId: string) =>
      this.#request<{ ok: boolean }>("DELETE", `/team/members/${encodeURIComponent(userId)}`).then(
        () => undefined,
      ),
    invoices: (): Promise<readonly Invoice[]> =>
      this.#request<{ invoices: Invoice[] }>("GET", "/team/billing").then((r) => r.invoices),
  };
}

export { AccountHandle, type Requester } from "./account.js";
