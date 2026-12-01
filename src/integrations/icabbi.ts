// iCabbi API client (read-only) — Telnyx Edge Runtime compatible (fetch + Web APIs only).
//
// Endpoint status re-verified against the live API on 2026-11-13 with the
// replacement key from references/iCabbi API revised.md (old key revoked):
//   GET /drivers?id=<id>          → 200, body.driver            (works)
//   GET /drivers?ref=<ref>        → 200, body.driver            (works; same family)
//   GET /drivers/sites/<id>       → 200, body.sites             (works)
//   GET /drivers/attributes/<id>  → 200, body.attributes        (works)
//   GET /attributes/driver        → 200, body.attributes        (works)
//   GET /sites                    → 200, code 401 "Permission Denied"
//                                   (roles_required: CLIENT_ACCESS — this key
//                                    lacks that role)
//   GET /accounts, /accounts/index → 401 Permission Denied (TBL_ACCOUNTS_BASIC).
//                                   NOTE: the previous key COULD list accounts;
//                                   the replacement key cannot. No tool depends
//                                   on account listing.
//   GET /bookings/index/<id>      → 200, code 400 "Please specify your phone
//                                   number or user account ID" — the key is
//                                   recognized but the booking endpoint needs
//                                   the booking's passenger identity. The Curb
//                                   Side Flow (Make keychain 195198) uses a
//                                   separate credential that reads bookings
//                                   WITHOUT identity params.
//
// Identity-parameter probes (2026-11-13, read-only, replacement key):
//   ?user_account_id=…, ?client_id=…, ?account_id=… → same 400 identity error
//   ?user_id=<tenant iCabbi user id>  → identity PASSES; lookup proceeds and
//       returns code 404 "Booking not found" for ids owned by other users.
//       → /bookings/index/<id>?user_id=<booking owner> is a viable read path
//         once the booking's owner is known. Moovex does not expose the
//         iCabbi user linkage (checked reservation + trip payloads on
//         2026-11-13): no user id or passenger phone is present.
//   ?profile_id= / ?user_id=<Moovex profileId> → 400 identity error (Moovex
//       ids are not iCabbi user ids)
//   /bookings, /bookings/index?… (list) → 400 "Please specify an ID"
//   /users/index → code 0, body.user (tenant users, client 42099); their ids
//       do NOT own integration-created crew bookings (swept all 50 on 2026-11-13)
// Conclusion: booking reads remain identity-scoped for this key. The read
// path is ready via getBookingById(id, { userId }) the moment a booking's
// iCabbi user id (or passenger phone) becomes available.
//
// Every response uses the same envelope:
//   { version, code, error, message, body, info?, warnings? }
// Success is code === "0" and error !== true (checked per the customer docs —
// never the HTTP status, which is 200 even for errors).

const DEFAULT_TIMEOUT_MS = 15_000;

export class IcabbiError extends Error {
  readonly status?: number;
  readonly code?: string | number;
  readonly endpoint?: string;
  constructor(message: string, opts?: { status?: number; code?: string | number; endpoint?: string }) {
    super(message);
    this.name = "IcabbiError";
    this.status = opts?.status;
    this.code = opts?.code;
    this.endpoint = opts?.endpoint;
  }
}

export class IcabbiAuthError extends IcabbiError {
  constructor(message: string, opts?: { status?: number; code?: string | number; endpoint?: string }) {
    super(message, opts);
    this.name = "IcabbiAuthError";
  }
}

export class IcabbiPermissionError extends IcabbiAuthError {
  constructor(message: string, opts?: { status?: number; code?: string | number; endpoint?: string }) {
    super(message, opts);
    this.name = "IcabbiPermissionError";
  }
}

export class IcabbiNotFoundError extends IcabbiError {
  constructor(message: string, opts?: { status?: number; code?: string | number; endpoint?: string }) {
    super(message, opts);
    this.name = "IcabbiNotFoundError";
  }
}

export class IcabbiNetworkError extends IcabbiError {
  constructor(message: string, opts?: { endpoint?: string }) {
    super(message, opts);
    this.name = "IcabbiNetworkError";
  }
}

// ── Raw API shapes (as observed in the live API) ─────────────────────────────

export interface IcabbiEnvelope<T = unknown> {
  version?: number;
  code?: string | number;
  error?: boolean;
  message?: string;
  body?: T;
  info?: unknown;
  warnings?: unknown;
}

export interface IcabbiVehicle {
  id?: string | number;
  ix?: string;
  ref?: string;
  active?: boolean;
  year?: number;
  reg?: string;
  plate?: string;
  make?: string;
  model?: string;
  colour?: string;
  primary_site_id?: number;
}

export interface IcabbiDriver {
  id: number;
  ix?: string;
  ref?: string;
  active?: string;
  deleted?: string;
  first_name?: string;
  last_name?: string;
  name?: string;
  phone?: string;
  mobile?: string;
  email?: string;
  vehicle?: IcabbiVehicle | null;
  start_date?: string;
}

export interface IcabbiSite {
  id: number;
  ref: string;
  title?: string;
  primary?: boolean;
}

/**
 * Booking payload. Live access is currently role-gated for our key, so the
 * full response shape is NOT verified yet. Only fields documented by the
 * customer's own integration are declared here; everything else stays unknown
 * rather than invented. `availableFields` reports what the live response
 * actually contained so the shape can be confirmed once access is granted.
 */
export interface IcabbiBooking {
  requestId: string;
  /** Known from the customer's Make blueprint: body.booking.extras_ids */
  extrasIds?: string[];
  /** Keys observed in body.booking (diagnostics; values are not copied). */
  availableFields: string[];
}

export interface IcabbiListResponse<T> {
  records: T[];
}

// ── Normalized shapes ────────────────────────────────────────────────────────

export interface NormalizedIcabbiVehicle {
  id: string | null;
  ref: string | null;
  reg: string | null;
  make: string | null;
  model: string | null;
  colour: string | null;
}

export interface NormalizedIcabbiDriver {
  id: string;
  ref: string | null;
  active: boolean | null;
  deleted: boolean | null;
  displayName: string | null;
  vehicle: NormalizedIcabbiVehicle | null;
}

export interface NormalizedIcabbiSite {
  id: string;
  ref: string;
  title: string | null;
}

export interface NormalizedIcabbiBooking {
  requestId: string;
  extrasIds: string[] | null;
  /** Keys actually present in the live body.booking (diagnostics only). */
  availableFields: string[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function str(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return String(value);
}

// ── Normalizers ──────────────────────────────────────────────────────────────

export function normalizeIcabbiDriver(raw: IcabbiDriver): NormalizedIcabbiDriver {
  const v = raw.vehicle ?? null;
  return {
    id: String(raw.id),
    ref: str(raw.ref),
    active: raw.active == null ? null : String(raw.active) === "1",
    deleted: raw.deleted == null ? null : String(raw.deleted) === "1",
    displayName: raw.name ?? (([raw.first_name, raw.last_name].filter(Boolean).join(" ") || null) as string | null),
    vehicle: v
      ? {
          id: str(v.id),
          ref: str(v.ref),
          reg: str(v.reg),
          make: str(v.make),
          model: str(v.model),
          colour: str(v.colour),
        }
      : null,
  };
}

export function normalizeIcabbiSite(raw: IcabbiSite): NormalizedIcabbiSite {
  return { id: String(raw.id), ref: String(raw.ref), title: str(raw.title) };
}

export function normalizeIcabbiBooking(requestId: string, rawBody: unknown): NormalizedIcabbiBooking {
  const booking = (rawBody as { booking?: Record<string, unknown> } | null)?.booking;
  const extrasRaw = booking?.extras_ids;
  const extrasIds =
    Array.isArray(extrasRaw)
      ? extrasRaw.map((x) => String(x)).filter(Boolean)
      : typeof extrasRaw === "string" && extrasRaw.length > 0
        ? extrasRaw.split(",").map((x) => x.trim()).filter(Boolean)
        : null;
  return {
    requestId,
    extrasIds,
    availableFields: booking && typeof booking === "object" ? Object.keys(booking) : [],
  };
}

// ── Client ───────────────────────────────────────────────────────────────────

export interface IcabbiConfig {
  baseUrl: string;
  appKey: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class IcabbiClient {
  private readonly baseUrl: string;
  private readonly basicAuth: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: IcabbiConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.basicAuth = `Basic ${btoa(`${config.appKey}:${config.secretKey}`)}`;
    this.doFetch = config.fetchImpl ?? ((...args) => fetch(...args));
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * GET an iCabbi booking by request id (the id stored in Moovex as
   * `metadata.icabbiRequestId`). NOTE: live access is identity-gated for our
   * key: the API requires the booking's passenger identity. When the booking's
   * owner is known, pass `identity.userId` (verified working: the identity
   * gate passes and the lookup proceeds) or `identity.phone` (E.164, not yet
   * verified). The method propagates the API's own error rather than
   * inventing data.
   */
  async getBookingById(
    requestId: number | string,
    identity?: { userId?: number | string; phone?: string },
  ): Promise<IcabbiBooking | null> {
    const params = new URLSearchParams();
    let identityCount = 0;
    if (identity?.userId != null && identity.userId !== "") {
      params.set("user_id", String(identity.userId));
      identityCount += 1;
    }
    if (identity?.phone) {
      params.set("phone", identity.phone);
      identityCount += 1;
    }
    const suffix = identityCount > 0 ? `?${params.toString()}` : "";
    const path = `/bookings/index/${encodeURIComponent(String(requestId))}${suffix}`;
    try {
      const body = await this.request<unknown>(path);
      if (body === null || body === undefined) return null;
      const normalized = normalizeIcabbiBooking(String(requestId), body);
      return {
        requestId: String(requestId),
        extrasIds: normalized.extrasIds ?? undefined,
        availableFields: normalized.availableFields,
      };
    } catch (e) {
      if (e instanceof IcabbiNotFoundError) return null;
      throw e;
    }
  }

  /** GET a driver by internal iCabbi id. Throws IcabbiNotFoundError when absent. */
  async getDriverById(driverId: number | string): Promise<IcabbiDriver> {
    const body = await this.request<{ driver: IcabbiDriver }>(`/drivers?id=${encodeURIComponent(String(driverId))}`);
    const driver = body?.driver;
    if (!driver || driver.id == null) {
      throw new IcabbiNotFoundError("Driver not found in iCabbi response", { endpoint: "/drivers" });
    }
    return driver;
  }

  /** GET all sites. Requires CLIENT_ACCESS role; throws IcabbiPermissionError otherwise. */
  async getSites(): Promise<IcabbiSite[]> {
    const body = await this.request<{ sites?: IcabbiSite[] }>("/sites");
    return body?.sites ?? [];
  }

  /**
   * Core GET with envelope handling. Success = code "0" and error !== true.
   * Envelope errors are converted to typed exceptions carrying the API's own
   * message; the HTTP status is never treated as success on its own.
   */
  private async request<T>(path: string): Promise<T> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, {
        headers: {
          Authorization: this.basicAuth,
          Accept: "application/json",
        },
        signal: abortIn(this.timeoutMs),
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        throw new IcabbiNetworkError(`request to ${path} timed out after ${this.timeoutMs}ms`, { endpoint: path });
      }
      throw new IcabbiNetworkError(`request to ${path} failed: ${asMessage(e)}`, { endpoint: path });
    }

    let envelope: IcabbiEnvelope<T> | null = null;
    try {
      envelope = (await res.json()) as IcabbiEnvelope<T>;
    } catch {
      envelope = null;
    }

    if (!envelope || typeof envelope !== "object") {
      if (res.status === 401 || res.status === 403) {
        throw new IcabbiAuthError(`iCabbi rejected the request to ${path} with HTTP ${res.status}`, {
          status: res.status,
          endpoint: path,
        });
      }
      throw new IcabbiError(`iCabbi returned a non-JSON response for ${path} (HTTP ${res.status})`, {
        status: res.status,
        endpoint: path,
      });
    }

    const ok = String(envelope.code) === "0" && envelope.error !== true;
    if (ok) return envelope.body as T;

    const message = envelope.message ?? "unknown iCabbi error";
    const code = envelope.code ?? res.status;
    const opts = { status: res.status, code, endpoint: path };

    if (String(code) === "404" || /not found/i.test(message)) {
      throw new IcabbiNotFoundError(message, opts);
    }
    if (String(code) === "401" || /permission denied|access denied/i.test(message)) {
      throw new IcabbiPermissionError(`iCabbi permission denied for ${path}: ${message}`, opts);
    }
    throw new IcabbiError(`iCabbi API error for ${path}: ${message}`, opts);
  }
}

/** Abort helper: AbortController + setTimeout (Web APIs) for Edge compatibility. */
function abortIn(ms: number): AbortSignal | undefined {
  // AbortController + setTimeout (Web APIs) for Edge Runtime compatibility.
  if (typeof AbortController === "undefined") return undefined;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

function asMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
