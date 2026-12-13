# @orderfill/sdk

Trade your own MetaTrader account from anywhere, using canonical symbol names.

```ts
import { OrderFill } from "@orderfill/sdk";

const client = new OrderFill({ token: process.env.ORDERFILL_API_KEY! });

// The same login again is the same account. Waits until it can trade.
const account = await client.connect({
  login: "49867700",
  password: process.env.MT_PASSWORD!,
  server: "HFMarketsGlobal-Demo",
});

const order = await account.placeOrder({ symbol: "XAUUSD", side: "buy", volume: 0.1, stopLoss: 3900 });

for await (const tick of account.ticks("XAUUSD")) {
  console.log(tick.bid, tick.ask); // keeps going through network drops
  if (tick.bid > 4100) break;
}

await account.closePosition(order.ticket!);
await client.close();
```

`XAUUSD` does not exist on Exness — their symbol is `XAUUSDm`. Deriv suffixes some
instruments with `.0`; other brokers use `.p`, `.raw` or a prefix. You write `XAUUSD`
and OrderFill translates it against the symbol list your account actually has, which
is the only source that is ever complete: availability differs between two accounts on
the *same* server, because it depends on the account's group.

## Connecting

`client.connect({ login, password, server })` is the whole setup. `platform` defaults to
`"mt5"` (pass `"mt4"` for MetaTrader 4); `label`, `chartSymbol`, `transport` and
`symbolMap` are optional.

- **Connect as often as you like.** The same login on the same server is always the
  same account: nothing is duplicated, and a changed password is saved.
- **It waits until the account can trade** (a cold start takes 20–40 s) and fails at once
  with `login_failed` if the broker refuses the login. `wait: false` returns straight
  away; `timeoutMs` (default 120 000) bounds the wait.
- **No label?** The account is named the way your broker names it, as MetaTrader's own
  apps show it.
- **Check `account.notice`.** Non-null means the account was saved but cannot connect
  yet (a server we are still finding). Show it to your user.

## Live data

```ts
account.ticks("EURUSD").on((tick) => console.log(tick.bid));      // a callback
for await (const positions of account.stream("positions")) { … }   // or a loop
account.stream("executions").on((fill) => console.log(fill.reason));
account.on("state", (state) => console.log(state));                // ready, degraded, reconnecting…
```

`ticks(symbol)` and `stream("positions" | "orders" | "executions" | "account")` return a
feed you can loop over, give a callback, or both; `feed.stop()` ends it. Positions and
orders arrive as the whole open set; ticks, fills and balances one at a time. A tick loop
gets the newest tick, never a backlog (`ticks(symbol, { latest: false })` keeps them all).

Every feed rides one connection per client, which looks after itself:

- **Network drops** reconnect forever with jittered backoff, and every feed resumes. You
  are sent the current positions, orders and balance again, and any fills you missed, so
  nothing that happened while you were offline is lost.
- **A dead connection** (nothing heard for 60 s; the server sends a heartbeat every 20 s)
  is closed and reopened.
- **A tick feed gone silent** for 60 s while the account is up (`staleAfterMs`) is
  resubscribed and reports `stale` meanwhile. Quiet markets at the weekend are normal.
- **`account.on("state")`** says `degraded` while the broker connection is being restored
  and `reconnecting` while yours is, so silence never looks like a quiet market.
- A feed ends only when you stop it, or when the account can no longer trade (removed,
  login refused).

**Orders use that connection too.** A connected account sends trading calls over the open
socket, which is the faster door (no per-request sign-in or connection setup), and over
REST whenever the socket is not open. If the socket drops with an order in flight, the
same call is retried over REST with the same idempotency key, so it is never sent twice.
`new OrderFill({ token, transport: "rest" })` keeps everything on REST.

Every result says where its time went: `result.timings` is `{ totalMs, platformMs,
engineMs, brokerMs }`, the broker's own answer time apart from OrderFill's.

On Node 20 and 21, pass the `ws` package's WebSocket: `new OrderFill({ token, WebSocket })`.

## Zero dependencies

`fetch`, `crypto` and the runtime's `WebSocket`, nothing else. Runs on Bun, Node 20+,
browsers and Workers.

## Things worth knowing

**Every order carries an idempotency key.** The client generates one if you do
not. If a connection drops and you retry, the same key returns the first result
rather than opening a second position. Pass your own stable key if you retry
across process restarts.

**Errors carry a hint.** `OrderFillError.hint` is written to be actionable —
when a symbol is refused, the hint names the call that lists the valid ones.

**Requests time out.** One attempt gives up after 60 s (`timeoutMs`) and is retried
like any network error, so a request in flight when the network dies can't hang your bot.

**Use one name per instrument.** `XAUUSD` and the broker's `XAUUSDm` are the same
instrument; list both and you watch and trade it twice.

**Positions keep their original stops.** `initialStopLoss`/`initialTakeProfit` are the
stops a position was opened with through OrderFill, after `stopLoss` has moved (to
break-even, say).

**Fills say why they happened.** `reason` is `client` (sent through OrderFill),
`manual` (someone trading by hand in MetaTrader), `expert` (another EA), `sl`, `tp` or
`stopout`. Every order OrderFill sends carries magic number 20250101 unless you pass
your own `magic`; `orderHistory()` lists finished orders with theirs.

**All times are UTC**, whatever time zone your broker's server keeps. MT4 times are
whole seconds, so an MT4 tick looks up to a second old (`approximateTime: true`); that
isn't lag.

## Reference

Every method is an operation in the OrderFill API contract, under the same name in
every official SDK.

**Brokers** (no key needed)

| Call | What it does |
|---|---|
| `client.brokers.list(q?)` | Search brokers. Popular, tested ones first. |
| `client.brokers.servers(slug)` | The servers under one broker. |
| `client.brokers.resolve(server)` | Which broker a server name belongs to. |

**Accounts**

| Call | What it does |
|---|---|
| `client.connect({ login, password, server })` | Connect an account and wait until it can trade. The same login again is the same account. |
| `client.addAccount(input)` | Save an account without waiting. |
| `client.close()` | Stop every feed and close the connection. |
| `client.accounts()` | Accounts this key can act on. |
| `account.get()` | One account. |
| `account.disconnect()` | Remove it. Open positions stay open at the broker. |
| `account.capabilities()` | What its platform supports. Never connects the account. |
| `account.summary()` | Balance, positions and orders in one round trip. |
| `account.info()` | Just balance, equity and margin. |

`account` is what `client.connect()` returned, or `client.account(id)`.

**Reading**

| Call | What it does |
|---|---|
| `account.positions()` | Open positions. |
| `account.orders()` | Working orders. |
| `account.executions({ from?, to? })` | Fills with commission, swap, fee and reason; the last 24 hours by default. |
| `account.orderHistory({ from?, to? })` | Finished orders: filled, cancelled, rejected, expired. |
| `account.quote(symbol)` | Latest bid and ask. |
| `account.candles(symbol, { timeframe, count })` | The latest N candles, newest last; or `{ timeframe, from?, to? }` for a range. Up to 5,000. |
| `account.marginFor({ symbol, side, volume, price? })` | Margin an order would need. Needs only `read`. |
| `account.profitFor({ symbol, side, volume, open, close })` | Profit between two prices: size a stop from a risk amount. Needs only `read`. |
| `account.health({ wake? })` | Connected to the broker and allowed to trade right now. `wake: false` never logs the account in. |
| `account.instruments()` | Digits, volume limits, and whether each symbol is tradable. |

**Symbols**

| Call | What it does |
|---|---|
| `account.symbols({ q?, all? })` | What the account can trade, both spellings. |
| `account.resolveSymbol(name)` | What one name becomes here. |
| `account.setSymbolOverride(name, brokerSymbol)` | Pin a mapping. `null` clears it. |

**Trading**: each sends an idempotency key, generated if you pass none.

| Call | What it does |
|---|---|
| `account.placeOrder(input, key?)` | Market, limit or stop. |
| `account.checkOrder(input)` | What the broker would say, margin included. Needs only `read`. |
| `account.cancelOrder(ticket, key?)` | Cancel a working order. |
| `account.modifyPosition(ticket, { stopLoss?, takeProfit? }, key?)` | Move stops (price, `...Pips` or `...Percent`). |
| `account.closePosition(ticket, { volume?, percent? }, key?)` | Close all or part of a position. |
| `account.closePositions({ symbol?, filter?, percent? }, key?)` | Bulk close; `filter` is `profitable` or `losing`. |
| `account.closeAll` / `closeProfitable` / `closeLosing(symbol?, key?)` | The same, by filter. |
| `account.setSymbolMap({ XAUUSD: ["XAUUSDm", "GOLD"] })` | Your broker's spellings, tried in order. Also accepted by `connect()` as `symbolMap`. |
| `account.modifyOrder(ticket, { price?, stopLoss?, takeProfit? }, key?)` | Move a pending order. Anything left out is kept. |

A stop can be a price (`stopLoss`), a distance in pips (`stopLossPips`) or a percent of the entry price (`stopLossPercent`); the same for `takeProfit`. Give each stop one way only. A close can be by lots or by percent, not both.

```ts
await account.placeOrder({ symbol: "XAUUSD", side: "buy", volume: 0.1, stopLossPips: 20, takeProfitPercent: 1 });
await account.closePosition(ticket, { percent: 50 }); // half, rounded down to the lot step
```

**Team**

| Call | What it does |
|---|---|
| `client.team.get()` | The team, its members, its plan and limits. |
| `client.team.mine()` | Every team you are in. |
| `client.team.invite(email, role)` / `revokeInvite(id)` / `accept(token)` | Invites. |
| `client.team.setRole(userId, role)` / `remove(userId)` | Members. |
| `client.team.invoices()` | Your invoices. |
| `client.keys.create/list/revoke` | Sign-in only: a key cannot manage keys. |

**Live data** (connected accounts)

| Call | What it does |
|---|---|
| `account.ticks(symbol, { latest?, intervalMs? })` | Live prices. |
| `account.stream(name)` | `positions`, `orders`, `executions` or `account`. |
| `account.on("state", fn)` | `connecting`, `ready`, `degraded`, `reconnecting`, `stale`, `failed`. |
| `account.close()` | Stop this account's feeds. |

## Advanced

`client.account(id)` gives every account call for an id you already know, without
connecting or waiting. `client.addAccount(input)` saves an account without waiting and
returns `{ account, notice, created }`.

`OrderFillStream` is the socket on its own, for when you want to manage subscriptions
yourself:

```ts
import { OrderFillStream } from "@orderfill/sdk";

const stream = new OrderFillStream({
  token: process.env.ORDERFILL_API_KEY!,
  onAccountState: (accountId, state) => console.log(accountId, state), // DEGRADED, READY, FAILED
});
const stop = await stream.watch(accountId, "ticks", (ticks) => console.log(ticks), { symbol: "XAUUSD" }, {
  onEnd: (reason) => console.warn("ticks ended:", reason), // removed, or login refused
});
```

It reconnects and resubscribes the same way connected accounts do; a rejected token is
the one thing it does not retry.


## Examples

`examples/` has short programs you can run with `bun examples/<name>.ts`:

| File | Shows |
|---|---|
| `first-order.ts` | Connect, check, place, read back. |
| `close-the-losers.ts` | Bulk close with a filter, and what `pending` means. |
| `watch-gold.ts` | Stream ticks for one symbol. |
| `every-symbol.ts` | Trade an instrument with no canonical name. |


## Install

```sh
npm install @orderfill/sdk
```

## Help

Docs: <https://docs.orderfill.trade>. Questions and problems: <support@orderfill.trade>.

## Licence

[PolyForm Shield 1.0.0](LICENSE). Use it in your own bots and products, including paid ones.
You may not use it to build or run something that competes with OrderFill.
