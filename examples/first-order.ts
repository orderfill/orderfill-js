/**
 * Connect an account, check an order, place it, read it back.
 *
 *   ORDERFILL_API_KEY=of_live_… MT5_LOGIN=… MT5_PASSWORD=… MT5_SERVER=Exness-MT5Trial9 \
 *     bun examples/first-order.ts
 */
import { OrderFill, OrderFillError } from "@orderfill/sdk";

const client = new OrderFill({
  token: process.env.ORDERFILL_API_KEY!,
  ...(process.env.ORDERFILL_BASE_URL ? { baseUrl: process.env.ORDERFILL_BASE_URL } : {}),
});

const { account, notice } = await client.connect({
  platform: "mt5",
  login: process.env.MT5_LOGIN!,
  password: process.env.MT5_PASSWORD!,
  server: process.env.MT5_SERVER!,
});
if (notice !== null) {
  console.warn(notice); // saved, but it cannot connect yet: tell your user
}

const gold = client.account(account.id);

// The first call connects the account and can take 20–40 seconds.
const check = await gold.checkOrder({ symbol: "XAUUSD", side: "buy", volume: 0.01 });
console.log("margin needed:", check.margin, check.message);

try {
  const result = await gold.placeOrder({ symbol: "XAUUSD", side: "buy", volume: 0.01 });
  if (!result.ok) {
    console.log("the broker declined:", result.message);
  }
} catch (error) {
  if (error instanceof OrderFillError) {
    console.error(error.code, error.message, error.hint);
  }
  throw error;
}

for (const position of await gold.positions()) {
  // `symbol` is what you sent; `brokerSymbol` is what your broker calls it.
  console.log(position.ticket, position.symbol, position.brokerSymbol, position.profit);
}
