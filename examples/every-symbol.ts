/**
 * Trade an instrument no canonical name covers, by its broker name.
 *
 *   ORDERFILL_API_KEY=of_live_… ACCOUNT_ID=… bun examples/every-symbol.ts "Some Index"
 */
import { OrderFill } from "@orderfill/sdk";

const client = new OrderFill({
  token: process.env.ORDERFILL_API_KEY!,
  ...(process.env.ORDERFILL_BASE_URL ? { baseUrl: process.env.ORDERFILL_BASE_URL } : {}),
});
const account = client.account(process.env.ACCOUNT_ID!);
const wanted = process.argv[2] ?? "";

// `all: true` lists everything the account has, including symbols with no
// canonical name (canonical: null). `q` narrows it by either name.
const { symbols } = await account.symbols({ all: true, q: wanted });
for (const s of symbols) {
  console.log(s.canonical ?? "(no canonical name)", "→", s.brokerSymbol, s.tradable ? "" : "(not tradable now)");
}

const exact = symbols.find((s) => s.brokerSymbol === wanted && s.tradable);
if (exact !== undefined) {
  // The broker's exact name is accepted. A near miss would be refused, not guessed.
  console.log(await account.placeOrder({ symbol: exact.brokerSymbol, side: "buy", volume: 0.01 }));
}
