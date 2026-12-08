/**
 * One error type, carrying the server's own code and hint.
 *
 * The hint is there because an agent reading an error should be able to fix
 * itself without going and reading the docs. When the API says a symbol is not
 * available, it also says which call lists the ones that are.
 */

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "plan_limit"
  /** The broker refused the account's stored login. Never retried. */
  | "login_failed"
  /** OrderFill has not reached the account's server before and is finding it. Retry in minutes. */
  | "server_unknown"
  | "rate_limited"
  | "upstream_failed"
  | "internal"
  /** The account's platform cannot do this. `details.capability` names what is missing. */
  | "not_supported"
  /** The request never reached us, or the response was not JSON. */
  | "network"
  /** A wait or a call ran out of time (connect waiting for the account, a socket call). */
  | "timeout"
  /** The client was closed. */
  | "closed";

export class OrderFillError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: unknown;
  readonly requestId: string | null;
  /** Present on the errors an agent can act on. Quote it to the user verbatim. */
  readonly hint: string | null;

  constructor(init: {
    code: ErrorCode;
    message: string;
    status: number;
    details?: unknown;
    requestId?: string | null;
  }) {
    super(init.message);
    this.name = "OrderFillError";
    this.code = init.code;
    this.status = init.status;
    this.details = init.details ?? null;
    this.requestId = init.requestId ?? null;
    const detail = init.details as { hint?: unknown } | null | undefined;
    this.hint = typeof detail?.hint === "string" ? detail.hint : null;
  }

  /**
   * True when trying the same request again could plausibly work (spec §7). By
   * code, not by status: a 501 `not_supported` is a server status that no
   * number of retries will change.
   */
  get retryable(): boolean {
    return (
      this.code === "rate_limited" ||
      this.code === "internal" ||
      this.code === "upstream_failed" ||
      this.code === "network" ||
      this.code === "timeout"
    );
  }
}
