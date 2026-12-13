/** Wire types for the OrderFill API. Hand-written. */

export type Platform = "mt5" | "mt4";
/**
 * How the account is traded: "ea" through an expert advisor on the account (some
 * prop firms forbid them), "api" without one, "auto" lets OrderFill pick.
 */
export type Transport = "auto" | "ea" | "api";
export type Side = "buy" | "sell";
export type OrderKind = "market" | "limit" | "stop";
export type KeyScope = "read" | "trade";
export type OrgRole = "owner" | "admin" | "member" | "viewer";
export type CloseFilter = "all" | "profitable" | "losing";
export type Timeframe = "M1" | "M5" | "M15" | "M30" | "H1" | "H4" | "D1" | "W1";
/** Unix milliseconds, an ISO 8601 string, or a Date. */
export type Instant = number | string | Date;

export interface Broker {
  readonly slug: string;
  readonly name: string;
  readonly popular: boolean;
  /**
   * Whether an account on this broker will connect today. When false you can
   * still add the account; it starts working once we finish setting the broker up.
   */
  readonly connectable: boolean;
  readonly logoUrl: string | null;
  /** Prefills the chart symbol. A guess; the account's own list is the truth. */
  readonly defaultSymbol: string | null;
  readonly serverPrefixes: readonly string[];
}

export interface BrokerServer {
  readonly name: string;
  readonly kind: "demo" | "live";
  /** A login has actually reached this server. */
  readonly verified: boolean;
}

/** What `update()` may change. Send only the fields that change. */
export interface AccountChanges {
  readonly password?: string;
  readonly label?: string | null;
  readonly chartSymbol?: string | null;
  readonly transport?: Transport;
}

export interface Account {
  readonly id: string;
  readonly platform: Platform;
  readonly login: string;
  readonly server: string;
  readonly transport: Transport;
  readonly label: string | null;
  readonly status: string;
  /**
   * A symbol this account trades, used when connecting it. Null until the first connect learns one.
   * You rarely need to set this — see `connect()`.
   */
  readonly chartSymbol: string | null;
}

export interface ConnectAccountInput {
  /** "mt5" when not given. */
  readonly platform?: Platform;
  readonly login: string;
  readonly password: string;
  /** Exactly as MT5 spells it, e.g. "Exness-MT5Trial9". Required. */
  readonly server: string;
  /** Optional. Derived from the server name when omitted. */
  readonly brokerSlug?: string;
  /** What you call your broker, if we have not catalogued them yet. */
  readonly brokerName?: string;
  readonly transport?: Transport;
  readonly label?: string;
  /** A symbol you trade. Optional: we probe your account for one otherwise. */
  readonly chartSymbol?: string;
  /**
   * This broker's spellings for canonical names, tried in order; the first the
   * account has is used. `{ XAUUSD: ["XAUUSDm", "GOLD"] }`. Aliases only.
   */
  readonly symbolMap?: SymbolMap;
}

/** Canonical name → this broker's spellings, tried in order. At most 5 per name. */
export type SymbolMap = Readonly<Record<string, readonly string[]>>;

/** `client.connect()`: the account, plus how long to wait for it to log in. */
export interface ConnectInput extends ConnectAccountInput {
  /** Wait until the account can trade (default). False returns as soon as it is saved. */
  readonly wait?: boolean;
  /** How long to wait. Default 120 000. */
  readonly timeoutMs?: number;
}

export interface AddAccountResult {
  readonly account: Account;
  /** Non-null when the account was accepted but cannot connect yet. Show it. */
  readonly notice: string | null;
  /** False when this login was already connected: the same account, found again. */
  readonly created: boolean;
}

export interface AccountSnapshot {
  readonly login: string;
  readonly currency: string;
  readonly balance: number;
  readonly equity: number;
  readonly margin: number;
  readonly marginFree: number;
  readonly profit: number;
  /** 100 means 1:100. */
  readonly leverage: number;
  readonly credit: number;
  /** Equity over margin, in percent. Null with no margin in use. */
  readonly marginLevel: number | null;
  /** Under netting an opposite order shrinks the position instead of opening a second. */
  readonly marginMode: "hedging" | "netting";
}

/**
 * Every object that names an instrument carries both names: `symbol` is the
 * canonical one where one exists (else the broker's), `brokerSymbol` is exactly
 * what the broker calls it. Either is valid to send back.
 */
interface Named {
  readonly symbol: string;
  readonly brokerSymbol: string;
}

export interface Position extends Named {
  readonly ticket: string;
  readonly side: Side;
  readonly volume: number;
  readonly openPrice: number;
  readonly currentPrice: number;
  readonly stopLoss: number | null;
  readonly takeProfit: number | null;
  readonly profit: number;
  /** Overnight financing charged so far. */
  readonly swap: number;
  readonly openedAt: number;
  /**
   * The stops it was opened with through OrderFill; `stopLoss`/`takeProfit` are the
   * current ones, which may have moved. Null when opened elsewhere (a terminal, an EA).
   */
  readonly initialStopLoss: number | null;
  readonly initialTakeProfit: number | null;
  /** The order's MetaTrader magic number (0 for none). OrderFill's own is 20250101. */
  readonly magic: number;
  readonly comment: string;
}

export interface Order extends Named {
  readonly ticket: string;
  readonly side: Side;
  readonly kind: OrderKind;
  readonly volume: number;
  readonly price: number | null;
  readonly stopLoss: number | null;
  readonly takeProfit: number | null;
  readonly placedAt: number;
  readonly magic: number;
  readonly comment: string;
}

/** A finished order: filled, cancelled, rejected or expired. */
export interface HistoricalOrder extends Named {
  readonly ticket: string;
  /** The position a filled order opened or closed. */
  readonly positionTicket: string | null;
  readonly side: Side;
  readonly kind: OrderKind;
  readonly volume: number;
  readonly price: number | null;
  readonly stopLoss: number | null;
  readonly takeProfit: number | null;
  readonly state: "filled" | "partial" | "cancelled" | "rejected" | "expired" | "other";
  readonly placedAt: number;
  readonly doneAt: number | null;
  readonly magic: number;
  readonly comment: string;
}

export interface OrderResult {
  readonly ok: boolean;
  readonly ticket: string | null;
  readonly price: number | null;
  readonly message: string;
  /**
   * Where the time went, in ms: the broker's own answer time, the trip to the
   * account's terminal and back, OrderFill's share, and the total on our side.
   */
  readonly timings?: {
    readonly totalMs: number;
    readonly platformMs: number;
    readonly engineMs: number;
    readonly brokerMs: number;
  };
  /** MT4 only: after a partial close, the ticket the rest of the position now has. */
  readonly remainingTicket?: string;
  /** The stop loss price that was set. */
  readonly stopLoss?: number;
  /** The take profit price that was set. */
  readonly takeProfit?: number;
  /** The lots a close actually closed. */
  readonly volume?: number;
}

export interface PlaceOrderInput {
  /**
   * A canonical name — "XAUUSD", "EURUSD", "BTCUSD". OrderFill translates it to
   * whatever this broker calls it. You never write XAUUSDm or EURUSD.p yourself.
   * An instrument with no canonical name is sent by the broker's exact name.
   */
  readonly symbol: string;
  readonly side: Side;
  readonly kind?: OrderKind;
  readonly volume: number;
  readonly price?: number;
  /** Each stop is given one way only: a price, a distance in pips, or a percent of the entry price. */
  readonly stopLoss?: number;
  readonly stopLossPips?: number;
  readonly stopLossPercent?: number;
  readonly takeProfit?: number;
  readonly takeProfitPips?: number;
  readonly takeProfitPercent?: number;
  readonly comment?: string;
  /** Your own MetaTrader magic number. OrderFill's (20250101) when not given. */
  readonly magic?: number;
}

/** Stops for an open position. Each stop is one way only: price, pips or percent. */
export interface ModifyPositionInput {
  readonly stopLoss?: number;
  readonly stopLossPips?: number;
  readonly stopLossPercent?: number;
  readonly takeProfit?: number;
  readonly takeProfitPips?: number;
  readonly takeProfitPercent?: number;
}

/** A pending order's price and stops. Anything left out is kept. */
export interface ModifyOrderInput extends ModifyPositionInput {
  readonly price?: number;
}

/** Close part of a position by lots or by percent, not both. Nothing given closes it all. */
export interface ClosePositionOptions {
  readonly volume?: number;
  readonly percent?: number;
}

/** Which positions to close, and what share of each (percent above 0, at most 100). */
export interface ClosePositionsOptions {
  readonly symbol?: string;
  readonly filter?: CloseFilter;
  readonly percent?: number;
}

export interface Execution extends Named {
  readonly id: string;
  /** The position this fill belongs to. */
  readonly ticket: string;
  readonly side: Side;
  readonly volume: number;
  readonly price: number;
  readonly profit: number;
  readonly commission: number;
  readonly swap: number;
  readonly fee: number;
  /** Opened a position, closed one, or reversed it. */
  readonly entry: "in" | "out" | "inout";
  /** The order that produced this fill. */
  readonly orderTicket: string;
  /**
   * Why it happened: an order sent through OrderFill (`client`), someone trading by
   * hand in a MetaTrader terminal or app (`manual`), another EA (`expert`), the
   * stop-loss, the take-profit, or a margin `stopout`. MT4 reads `sl`/`tp`/`stopout`
   * from the broker's close comment.
   */
  readonly reason: "client" | "manual" | "expert" | "sl" | "tp" | "stopout" | "other";
  readonly at: number;
  readonly magic: number;
  readonly comment: string;
}

export interface AccountSummary {
  readonly account: AccountSnapshot;
  readonly positions: readonly Position[];
  readonly orders: readonly Order[];
}

export interface Quote extends Named {
  readonly bid: number;
  readonly ask: number;
  /** UTC milliseconds, whatever time zone the broker's server keeps. */
  readonly time: number;
  /** MT4: whole seconds, so up to a second early. */
  readonly approximateTime?: boolean;
}

export interface Candle {
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

/** A range with `from`/`to` (the last 24 hours by default), or the latest `count`, newest last. */
export type CandleQuery =
  | { readonly timeframe: Timeframe; readonly from?: Instant; readonly to?: Instant; readonly count?: never }
  | { readonly timeframe: Timeframe; readonly count: number; readonly from?: never; readonly to?: never };

export interface TimeRange {
  readonly from?: Instant;
  readonly to?: Instant;
}

export interface Instrument extends Named {
  readonly description: string;
  readonly digits: number;
  readonly minVolume: number;
  readonly maxVolume: number;
  readonly volumeStep: number;
  /** Units in one lot. */
  readonly contractSize: number;
  /** The smallest price move, and what it is worth for one lot in your account currency. */
  readonly tickSize: number;
  readonly tickValue: number;
  /** Overnight financing per lot, as the broker quotes it. */
  readonly swapLong: number;
  readonly swapShort: number;
  readonly baseCurrency: string;
  readonly profitCurrency: string;
  readonly marginCurrency: string;
  readonly tradable: boolean;
  /** How close to the price, in points, stops may be set. Null when the terminal does not say. */
  readonly stopsLevel: number | null;
  /** How close the price may come to an order or stop before it is frozen. Null when not said. */
  readonly freezeLevel: number | null;
}

/** Whether the account can trade right now. */
export interface Health {
  readonly connected: boolean;
  readonly tradeAllowed: boolean;
  /** Last measured round trip to the broker. Null before the first one. */
  readonly pingMs: number | null;
  readonly build: number;
  /** The account's engine session: READY, or DEGRADED while it reconnects to the broker. */
  readonly state: string;
  /**
   * While a connect is under way: what it is doing. Present on `health({ wake: false })`
   * for an account that is not connected yet; null or absent otherwise.
   */
  readonly connecting?: Connecting | null;
}

/** The steps of logging an account in, in order. */
export interface Connecting {
  readonly stage: "preparing" | "finding_server" | "logging_in";
  /** Unix milliseconds when this stage began. */
  readonly startedAt: number;
  /** Which try this is, from 1. */
  readonly attempt: number;
  /** True when the broker is slower to answer than usual. */
  readonly slow?: true;
}

export interface MarginInput {
  readonly symbol: string;
  readonly side: Side;
  readonly volume: number;
  /** The current price on that side when omitted. */
  readonly price?: number;
}

export interface ProfitInput {
  readonly symbol: string;
  readonly side: Side;
  readonly volume: number;
  readonly open: number;
  readonly close: number;
}

/** What the broker would say to an order, without sending it. */
export interface OrderCheck {
  readonly ok: boolean;
  readonly margin: number | null;
  readonly marginFree: number | null;
  readonly message: string;
}

/**
 * A bulk close. `pending` lists closes the broker accepted but had not confirmed
 * when we answered: not failures, and they do not make `ok` false.
 */
export interface CloseSummary {
  readonly ok: boolean;
  readonly requested: number;
  readonly closed: number;
  readonly pending: readonly string[];
  readonly failures: readonly { readonly ticket: string; readonly message: string }[];
  readonly message: string;
  /** Where the time went, in ms, as on an `OrderResult`. Absent on older servers. */
  readonly timings?: {
    readonly totalMs: number;
    readonly platformMs: number;
    readonly engineMs: number;
    readonly brokerMs: number;
  };
}

export interface Capabilities {
  readonly quotes: boolean;
  readonly candles: boolean;
  readonly ticks: boolean;
  readonly executions: boolean;
  readonly pendingOrders: boolean;
  readonly orderCheck: boolean;
  readonly closeFilters: boolean;
  readonly rawSymbols: boolean;
  readonly modifyOrder: boolean;
  readonly health: boolean;
  /** marginFor and profitFor. */
  readonly calc: boolean;
}

export interface SymbolsQuery {
  /** Filters either name, case-insensitively. */
  readonly q?: string;
  /** Add every symbol on the account with no canonical name. */
  readonly all?: boolean;
}

export interface ResolvedSymbol {
  /** Null for an instrument no canonical name covers; trade it by `brokerSymbol`. */
  readonly canonical: string | null;
  /** What this broker calls it. What actually goes on the wire to MetaTrader. */
  readonly brokerSymbol: string;
  /** False when the broker lists it but will not accept new orders right now. */
  readonly tradable: boolean;
  /** How we worked it out, for when you want to check our reasoning. */
  readonly how: "override" | "exact" | "affix" | "prefix" | "currency" | "raw";
}

export interface SymbolsResult {
  /** The suffix this account's broker uses, learned from its symbol list. "" for none. */
  readonly affix: string;
  readonly symbols: readonly ResolvedSymbol[];
  /** Canonical names we refused to map, and why. Deliberately not guessed at. */
  readonly unresolved: readonly { canonical: string; reason: string }[];
}

export interface ApiKey {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly scope: KeyScope;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

export interface MintedKey extends Omit<ApiKey, "lastUsedAt" | "revokedAt" | "createdAt"> {
  /** The whole key. Shown once, by us and by this type. Store it now. */
  readonly key: string;
}

export interface PlanLimits {
  readonly code: string;
  readonly name: string;
  readonly accountCap: number;
  readonly sessionCap: number;
  /** Reads per second for the whole team. Null is uncapped. */
  readonly readsPerSecond: number | null;
  /** Reads you may spend at once after a quiet spell. */
  readonly readBurst: number;
  /** Trading calls per second, a budget separate from reads. */
  readonly ordersPerSecond: number;
  /** The shortest stream interval the plan allows, in milliseconds. */
  readonly streamIntervalFloorMs: number;
  readonly idleSeconds: number;
  readonly pool: string;
  readonly ordersIncluded: number;
  readonly overageCents: number;
  readonly monthlyCents: number;
}

export interface TeamMember {
  readonly userId: string;
  readonly username: string;
  readonly email: string;
  readonly role: OrgRole;
}

export interface Team {
  readonly team: {
    readonly id: string;
    readonly name: string;
    readonly personal: boolean;
    readonly plan: string;
    readonly yourRole: OrgRole;
  };
  readonly limits: PlanLimits;
  readonly members: readonly TeamMember[];
  readonly invites: readonly { id: string; email: string; role: OrgRole; expiresAt: string }[];
}

export interface TeamMembership {
  readonly id: string;
  readonly name: string;
  readonly personal: boolean;
  readonly plan: string;
  readonly role: OrgRole;
}

export interface Invoice {
  readonly id: string;
  readonly period: string;
  readonly planCode: string;
  readonly status: "draft" | "open" | "paid" | "void";
  readonly subtotalCents: number;
  readonly lines: readonly {
    description: string;
    quantity: number;
    unitCents: number;
    amountCents: number;
  }[];
  readonly paidAt: string | null;
}

// ── TradingView alerts ───────────────────────────────────────────────────────

/** How an account's webhook trades. Every field has a default that works. */
export interface WebhookSettings {
  /** Lots when an alert gives none, and for TradingView's strategy message. Null: the symbol's smallest. */
  readonly defaultVolume: number | null;
  /** An alert asking for more lots than this trades nothing. Null: no limit. */
  readonly maxVolume: number | null;
  /** A buy closes this symbol's sells first, and a sell its buys. On by default. */
  readonly closeOpposite: boolean;
  /** TradingView names → the name to trade, for chart feeds with their own names. */
  readonly symbols: Readonly<Record<string, string>>;
}

/** Only the settings you pass change. Null clears a lot size. */
export interface WebhookSettingsChanges {
  readonly defaultVolume?: number | null;
  readonly maxVolume?: number | null;
  readonly closeOpposite?: boolean;
  readonly symbols?: Readonly<Record<string, string>>;
}

export interface Webhook {
  readonly enabled: boolean;
  /** Paste into the alert's Webhook URL box. A secret: anyone with it can trade the account. */
  readonly url: string | null;
  readonly settings: WebhookSettings;
  /** Ready to paste into an alert placed by hand. A strategy alert needs none. */
  readonly messages: { readonly buy: string; readonly sell: string; readonly closeAll: string } | null;
  /** The same order as JSON. */
  readonly example: Readonly<Record<string, unknown>> | null;
}

/** One alert the webhook received, and what became of it. */
export interface WebhookDelivery {
  readonly id: string;
  readonly accountId: string;
  /** rejected: the message couldn't be read. failed: read, but the broker or a setting stopped it. */
  readonly status: "received" | "executing" | "filled" | "failed" | "rejected";
  readonly action: string | null;
  readonly payload: unknown;
  readonly result: unknown;
  readonly error: string | null;
  readonly receivedAt: string;
  readonly doneAt: string | null;
  readonly latencyMs: number | null;
}

// ── groups ───────────────────────────────────────────────────────────────────

/**
 * How many lots an account in a group trades: what the alert says (for copying, the
 * master's lots), always the same, a multiple, or (copying) in proportion to its
 * balance against the master's.
 */
export type Lots =
  | { readonly mode: "alert" }
  | { readonly mode: "fixed"; readonly value: number }
  | { readonly mode: "times"; readonly value: number }
  | { readonly mode: "balance" };

/** `tradingview`: one webhook URL for every account in it. `copy`: a master copied to the rest. */
export type GroupKind = "tradingview" | "copy";

export interface GroupAccount {
  readonly accountId: string;
  readonly name: string;
  /** Off: it stays in the group with its settings and is skipped. */
  readonly enabled: boolean;
  readonly lots: Lots;
  /** Copy groups: copying to it pauses after it loses this much in a day. */
  readonly maxDailyLoss: number | null;
  /** Why OrderFill switched it off by itself, in plain words. */
  readonly pausedReason: string | null;
}

export interface Group {
  readonly id: string;
  readonly name: string;
  readonly kind: GroupKind;
  /** `paused` trades nothing. */
  readonly state: "on" | "paused";
  /** TradingView groups: paste into every alert. A secret: anyone with it can trade these accounts. */
  readonly url: string | null;
  readonly settings: WebhookSettings;
  /** Copy groups: where trades come from. */
  readonly master: { readonly accountId: string; readonly name: string } | null;
  /** Copy groups: record what would be copied, send nothing. */
  readonly practice: boolean;
  /** Copy groups: also copy what the master already holds when copying starts. */
  readonly copyExisting: boolean;
  readonly accounts: readonly GroupAccount[];
  readonly createdAt: string;
}

export interface NewGroupInput {
  readonly name: string;
  readonly kind: GroupKind;
  readonly accountIds?: readonly string[];
  /** Required for a copy group. */
  readonly masterAccountId?: string;
}

export interface GroupChanges {
  readonly name?: string;
  readonly state?: "on" | "paused";
  readonly practice?: boolean;
  readonly copyExisting?: boolean;
  readonly settings?: WebhookSettingsChanges;
}

export interface GroupAccountChanges {
  readonly enabled?: boolean;
  readonly lots?: Lots;
  readonly maxDailyLoss?: number | null;
}

/** One master trade, copied to one account. */
export interface Copy {
  readonly id: string;
  readonly masterAccountId: string;
  readonly masterTicket: string;
  readonly followerAccountId: string;
  readonly followerTicket: string | null;
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly masterVolume: number;
  readonly followerVolume: number | null;
  /** `open`, `closed`, `skipped` (see `reason`), `failed` (the broker's reason), `practice`. */
  readonly state: string;
  readonly reason: string | null;
  readonly latencyMs: number | null;
  readonly openedAt: string;
  readonly closedAt: string | null;
}

/** What a copy group did, in plain words. */
export interface CopyEvent {
  readonly id: string;
  readonly followerAccountId: string | null;
  readonly masterTicket: string | null;
  /** opened, closed, reduced, modified, skipped, failed, paused, practice. */
  readonly kind: string;
  readonly message: string;
  readonly latencyMs: number | null;
  readonly at: string;
}
