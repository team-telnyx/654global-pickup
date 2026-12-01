// Make.com curbside-release webhook client — Telnyx Edge Runtime compatible
// (fetch + Web APIs only).
//
// The webhook performs the crew-curbside handoff that dispatch previously did
// by hand. Two variants exist:
//   • Production scenario (5693243): reads and updates the iCabbi booking
//     (extra "C") and texts the real driver via SimpleTexting.
//   • Dedicated TEST scenario (7061473): performs READ-ONLY lookups and posts
//     simulated results to Slack. It does not update production iCabbi
//     bookings and does not text real drivers.
// Both receive `{ tripId, token, key }` where `token` is a live Moovex bearer
// token and `key` is the webhook's own Make key.
//
// Honesty rule: a 2xx response means the webhook ACCEPTED the request — it is
// NOT proof that a driver was notified, released, or dispatched. Callers must
// never treat it as a completed real-world action.

export interface MakeCurbsideTrigger {
  /** Moovex trip id (numeric string). */
  tripId: string;
  /** Live Moovex bearer token for the trip lookup inside the scenario. */
  token: string;
  /** The webhook's own Make key (secret; never logged). */
  key: string;
}

export type MakeCurbsideResult =
  | { ok: true; httpStatus: number; body: string | null }
  | { ok: false; httpStatus: number | null; body: string | null; error: string };

export interface MakeCurbsideConfig {
  /** Full webhook URL (e.g. https://hook.us2.make.com/<id>). Secret-bearing; never logged. */
  url: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10000;

export class MakeCurbsideClient {
  private readonly url: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: MakeCurbsideConfig) {
    this.url = config.url;
    this.doFetch = config.fetchImpl ?? ((...args) => fetch(...args));
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * POST {tripId, token, key} to the webhook. Resolves with ok=false (never
   * throws) for HTTP errors and network failures so the tool can translate
   * them into honest agent responses. The key is sent in the body only and
   * never appears in error messages.
   */
  async trigger(req: MakeCurbsideTrigger): Promise<MakeCurbsideResult> {
    let res: Response;
    try {
      res = await this.doFetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tripId: req.tripId, token: req.token, key: req.key }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      return { ok: false, httpStatus: null, body: null, error: `Make.com request failed: ${(e as Error).message}` };
    }
    const text = await res.text().catch(() => "");
    const body = text.length > 0 ? text.slice(0, 2000) : null;
    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        httpStatus: res.status,
        body,
        error: `Make.com webhook responded with HTTP ${res.status}`,
      };
    }
    return { ok: true, httpStatus: res.status, body };
  }
}
