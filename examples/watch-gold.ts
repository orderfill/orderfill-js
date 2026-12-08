/**
 * Stream gold prices instead of polling for them.
 *
 *   ORDERFILL_API_KEY=of_live_… ACCOUNT_ID=… bun examples/watch-gold.ts
 */
import { OrderFillStream, type Quote } from "@orderfill/sdk";

const stream = new OrderFillStream({
  token: process.env.ORDERFILL_API_KEY!,
  ...(process.env.ORDERFILL_BASE_URL ? { url: `${process.env.ORDERFILL_BASE_URL.replace(/^http/, "ws")}/ws` } : {}),
  onStatus: (status) => console.log("stream:", status.state),
});

const stop = await stream.watch(
  process.env.ACCOUNT_ID!,
  "ticks",
  (items) => {
    for (const quote of items as Quote[]) {
      console.log(quote.symbol, quote.bid, quote.ask);
    }
  },
  { symbol: "XAUUSD" },
);

// Stop after a minute. Closing the socket would end every subscription too.
setTimeout(() => {
  void stop().then(() => stream.close());
}, 60_000);
