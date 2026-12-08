/**
 * Close every losing position on one account.
 *
 *   ORDERFILL_API_KEY=of_live_… ACCOUNT_ID=… bun examples/close-the-losers.ts
 */
import { OrderFill } from "@orderfill/sdk";

const client = new OrderFill({
  token: process.env.ORDERFILL_API_KEY!,
  ...(process.env.ORDERFILL_BASE_URL ? { baseUrl: process.env.ORDERFILL_BASE_URL } : {}),
});
const account = client.account(process.env.ACCOUNT_ID!);

const summary = await account.closePositions({ filter: "losing" });
console.log(`closed ${summary.closed} of ${summary.requested}`);

// Pending closes were accepted by the broker and not yet confirmed. They are not
// failures; look again in a moment rather than retrying them.
if (summary.pending.length > 0) {
  console.log("awaiting confirmation:", summary.pending.join(", "));
}
for (const failure of summary.failures) {
  console.error(`ticket ${failure.ticket}: ${failure.message}`);
}
