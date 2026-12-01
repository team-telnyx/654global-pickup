// iCabbi track-my-taxi live tracking client (read-only) — Telnyx Edge Runtime
// compatible (fetch + Web APIs only).
//
// Live source (verified against production on 2026-11-12):
//   Moovex reservations expose `metadata.icabbiTrackingUrl` — a per-trip
//   "track my taxi" link of the form https://<TOKEN>.track.taxi/i/<TOKEN>
//   (token case-sensitive; the same token is in the host and the path).
//   The passenger tracking app polls the SAME URL with AJAX headers and
//   receives a JSON booking object:
//     { status: "NEW"|"ENROUTE"|"ARRIVED"|"MADECONTACT"|"DROPPINGOFF"
//              |"NOSHOW"|"COMPLETED"|"CANCELLED"...,
//       eta: <minutes, supplied by iCabbi only while ENROUTE>,
//       driver: { id, name, photo, lat, lng, lat_lng_last_updated,
//                 vehicle: { make, model, colour } },
//       address: { formatted, lat, lng }, destination: { lat, lng },
//       trackmytaxi_config: { phone } }
//   The tracking session expires after the trip ends (the poll then returns
//   HTTP 200 with JSON body { status: 404, message: "Booking not found" }).
//
// Security rules enforced here:
//   • Driver PII (name, photo, phone, plate) is never returned to callers.
//   • The tracking token is never echoed back or logged.
//   • eta is only reported when iCabbi itself supplies a positive value —
//     no ETA is ever computed from GPS coordinates or timestamps.

const TRACKING_TIMEOUT_MS = 10_000;
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export type TrackingState =
  | "new"
  | "enroute"
  | "arrived"
  | "passenger_contacted"
  | "dropping_off"
  | "no_show"
  | "completed"
  | "cancelled"
  | "unknown";

const STATUS_MAP: Record<string, TrackingState> = {
  NEW: "new",
  ENROUTE: "enroute",
  ARRIVED: "arrived",
  MADECONTACT: "passenger_contacted",
  DROPPINGOFF: "dropping_off",
  NOSHOW: "no_show",
  COMPLETED: "completed",
};

export interface TrackingDriverPosition {
  lat: number;
  lng: number;
  /** ISO-8601 UTC timestamp of the last driver position update, if provided. */
  lastUpdated: string | null;
}

export interface TrackingVehicle {
  make: string | null;
  model: string | null;
  colour: string | null;
}

export interface TrackingPollResult {
  /** True only when the live poll returned a resolvable booking payload. */
  ok: boolean;
  /** Why live data is missing, when it is. */
  status: "ok" | "booking_not_found" | "unavailable" | "error";
  error?: string;
  /** ISO-8601 UTC timestamp of the poll. */
  retrievedAt: string;
  /** Raw iCabbi dispatch status (e.g. "ENROUTE"); null when unknown. */
  dispatchStatus: string | null;
  /** Normalized dispatch state (never PII). */
  state: TrackingState;
  /** iCabbi-supplied ETA in minutes; null unless the API supplied one. */
  etaMinutes: number | null;
  driverPosition: TrackingDriverPosition | null;
  vehicle: TrackingVehicle | null;
}

export interface TrackingPollOutcome {
  result: TrackingPollResult | null;
}

export class IcabbiTrackingClient {
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
    this.doFetch = options.fetchImpl ?? ((...args) => fetch(...args));
    this.timeoutMs = options.timeoutMs ?? TRACKING_TIMEOUT_MS;
  }

  /**
   * Poll the live tracking endpoint for one trip.
   * `trackingUrl` is Moovex `metadata.icabbiTrackingUrl` (token-bearing);
   * the token is never included in errors or results.
   */
  async poll(trackingUrl: string): Promise<TrackingPollResult> {
    const retrievedAt = new Date().toISOString();
    const fail = (status: TrackingPollResult["status"], error: string): TrackingPollResult => ({
      ok: false,
      status,
      error,
      retrievedAt,
      dispatchStatus: null,
      state: "unknown",
      etaMinutes: null,
      driverPosition: null,
      vehicle: null,
    });

    if (!trackingUrl || !/^https?:\/\//i.test(trackingUrl)) {
      return fail("error", "tracking url missing or malformed");
    }

    let res: Response;
    try {
      res = await this.doFetch(trackingUrl, {
        headers: {
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          Referer: trackingUrl,
          "User-Agent": BROWSER_UA,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "follow",
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return fail("error", `tracking poll network error: ${message}`);
    }

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      // iCabbi returns its error envelope in the body even with an error
      // status (e.g. HTTP 404 with {"status":404,"message":"Booking not
      // found"}). Parse it so expired tracking sessions are distinguishable
      // from transport failures.
      if (text.trimStart().startsWith("{")) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed.status === 404 && typeof parsed.message === "string") {
            return fail("booking_not_found", `tracking booking not found: ${parsed.message}`);
          }
        } catch { /* fall through to generic error */ }
      }
      return fail("error", `tracking poll http ${res.status}`);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return fail("unavailable", "tracking endpoint returned non-JSON (tracking session unavailable)");
    }

    if (json !== null && typeof json === "object" && !Array.isArray(json)) {
      const obj = json as Record<string, unknown>;
      // iCabbi error envelope: { status: 404, message: "Booking not found" }
      if (obj.status === 404 && typeof obj.message === "string") {
        return fail("booking_not_found", `tracking booking not found: ${obj.message}`);
      }
      // Success payload: booking object with status / driver / eta
      if (typeof obj.status === "string" || obj.driver !== undefined) {
        return this.mapBooking(obj, retrievedAt);
      }
    }
    return fail("unavailable", "tracking response did not contain a booking payload");
  }

  /** Map a live booking payload to a PII-free result. */
  private mapBooking(raw: Record<string, unknown>, retrievedAt: string): TrackingPollResult {
    const rawStatus = typeof raw.status === "string" ? raw.status.toUpperCase() : null;
    const state = rawStatus ? (STATUS_MAP[rawStatus] ?? (/CANCEL/.test(rawStatus) ? "cancelled" : "unknown")) : "unknown";

    // ETA: only when iCabbi itself supplies a positive number.
    let etaMinutes: number | null = null;
    if (typeof raw.eta === "number" && Number.isFinite(raw.eta) && raw.eta > 0) {
      etaMinutes = raw.eta;
    } else if (typeof raw.eta === "string" && raw.eta.trim() !== "" && Number.isFinite(Number(raw.eta))) {
      const n = Number(raw.eta);
      if (n > 0) etaMinutes = n;
    }

    // Driver: coordinates only — never name, photo, phone, or plate.
    let driverPosition: TrackingDriverPosition | null = null;
    const driver = raw.driver;
    if (driver && typeof driver === "object" && !Array.isArray(driver)) {
      const d = driver as Record<string, unknown>;
      const lat = typeof d.lat === "number" ? d.lat : Number(d.lat);
      const lng = typeof d.lng === "number" ? d.lng : Number(d.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
        driverPosition = {
          lat,
          lng,
          lastUpdated: isoFromUnixSeconds(d.lat_lng_last_updated),
        };
      }
    }

    // Vehicle: make/model/colour only — never the plate.
    let vehicle: TrackingVehicle | null = null;
    const veh = driver && typeof driver === "object" ? (driver as Record<string, unknown>).vehicle : null;
    if (veh && typeof veh === "object" && !Array.isArray(veh)) {
      const v = veh as Record<string, unknown>;
      vehicle = {
        make: str(v.make),
        model: str(v.model),
        colour: str(v.colour),
      };
    }

    return {
      ok: true,
      status: "ok",
      retrievedAt,
      dispatchStatus: rawStatus,
      state,
      etaMinutes,
      driverPosition,
      vehicle,
    };
  }
}

function str(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === "" ? null : s;
}

/** Unix seconds (number or numeric string) → ISO-8601 UTC string; null-safe. */
function isoFromUnixSeconds(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}
