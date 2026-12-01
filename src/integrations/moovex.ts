// Moovex API client (read-only) — Telnyx Edge Runtime compatible.
//
// Endpoints (verified against the live API and the customer's Make blueprints):
//   POST /api/v1/auth/client        {clientId, clientSecret} → {token, expiredIn}
//   GET  /api/v1/trips?ids[]=<id>   → {records:[trip]}  (also accepts flightNumber+fromDate+toDate)
//   GET  /api/v1/reservations/single/<id> → reservation, metadata.icabbiRequestId
//   GET  /api/v1/reservations?fromDate=<unix>&toDate=<unix>[&flightNumber=&limit=&page=]
//   GET  /api/v1/drivers/single/<id> → {firstName,lastName,phone,...}
//
// Auth header convention (from Moovex- Curb Side Flow.blueprint.json):
//   Authorization: Bearer <token>, Authorization-Type: client, Accept: application/json
//
// fromDate/toDate must be unix seconds or naive ISO-8601 wall-clock strings
// without a timezone offset (validated by the live API).

const DEFAULT_TIMEOUT_MS = 30_000;
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const FALLBACK_TOKEN_TTL_MS = 3_600_000;

export class MoovexError extends Error {
  readonly status?: number;
  readonly endpoint?: string;
  constructor(message: string, opts?: { status?: number; endpoint?: string }) {
    super(message);
    this.name = "MoovexError";
    this.status = opts?.status;
    this.endpoint = opts?.endpoint;
  }
}

export class MoovexAuthError extends MoovexError {
  constructor(message: string, opts?: { status?: number; endpoint?: string }) {
    super(message, opts);
    this.name = "MoovexAuthError";
  }
}

export class MoovexNotFoundError extends MoovexError {
  constructor(message: string, opts?: { status?: number; endpoint?: string }) {
    super(message, opts);
    this.name = "MoovexNotFoundError";
  }
}

export class MoovexNetworkError extends MoovexError {
  constructor(message: string, opts?: { endpoint?: string }) {
    super(message, opts);
    this.name = "MoovexNetworkError";
  }
}

// ── Raw API shapes (as observed in the live API) ─────────────────────────────

export interface MoovexAddress {
  name?: string;
  description?: string;
  lat?: number;
  lng?: number;
}

export interface MoovexFlight {
  number?: string;
  airline?: string;
  scheduledTime?: number;
  actualTime?: number;
  status?: string;
  relevantTimeType?: string;
}

export interface MoovexTripReservationStub {
  id: number;
  status?: string;
  seats?: number;
  date?: number;
  dateType?: string;
}

export interface MoovexTripDriver {
  id?: number;
  name?: string;
  isVirtual?: boolean;
  isManualAssignment?: boolean;
}

export interface MoovexTripLabel {
  key?: string;
  value?: string;
  type?: string;
}

export interface MoovexTrip {
  id: number;
  date?: number;
  timezone?: string;
  status?: string;
  seats?: number;
  type?: string;
  profiles?: string[];
  stops?: Array<{
    id?: string;
    address?: MoovexAddress;
    date?: number;
    passengers?: Array<{ name?: string; stopType?: string; reservation?: MoovexTripReservationStub }>;
  }>;
  flightNumber?: string;
  airline?: string;
  scheduledFlightTime?: number;
  actualFlightTime?: number;
  flightStatus?: string;
  from?: MoovexAddress;
  to?: MoovexAddress;
  endTripETA?: number;
  labels?: MoovexTripLabel[];
  price?: number;
  reservationsCount?: number;
  reservations?: MoovexTripReservationStub[];
  driver?: MoovexTripDriver;
}

export interface MoovexReservation {
  id: number;
  date?: number;
  timezone?: string;
  status?: string;
  seats?: number;
  type?: string;
  fromAddress?: MoovexAddress;
  toAddress?: MoovexAddress;
  from?: MoovexAddress;
  to?: MoovexAddress;
  tripId?: number;
  passengerLabel?: string;
  labels?: MoovexTripLabel[];
  flight?: MoovexFlight;
  metadata?: { icabbiRequestId?: string; icabbiTrackingUrl?: string };
  tripDetails?: { id?: number; status?: string; plannedPickupTime?: number; plannedDropTime?: number };
}

export interface MoovexDriver {
  id?: number;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  phone?: string;
  email?: string;
  status?: string;
  currentVehicleId?: number;
  availableVehicles?: Array<{ id?: number; name?: string }>;
  externalId?: string;
}

export interface MoovexListResponse<T> {
  records: T[];
  page: number;
  limit: number;
  totalResults: number;
  totalPages: number;
}

// ── Normalized shapes ─────────────────────────────────────────────────────────

export interface NormalizedDriver {
  id?: string;
  externalId?: string;
  displayName?: string;
  phone?: string;
  vehicle?: string;
  status?: string;
  isVirtual?: boolean;
}

export interface NormalizedReservation {
  id: string;
  tripId?: string;
  status?: string;
  pickupLocation?: string;
  scheduledPickupTime?: string;
  plannedPickupTime?: string;
  /** IANA timezone from Moovex (e.g. "America/Chicago") — how local times are spoken. */
  timezone?: string;
  flightNumber?: string;
  airline?: string;
  flightStatus?: string;
  metadata: { icabbiRequestId?: string; icabbiTrackingUrl?: string };
}

export interface NormalizedTrip {
  tripId: string;
  flightNumber?: string;
  pickupLocation?: string;
  dropoffLocation?: string;
  scheduledPickupTime?: string;
  scheduledFlightTime?: string;
  actualFlightTime?: string;
  flightStatus?: string;
  timezone?: string;
  driver?: NormalizedDriver;
  reservations: Array<{ id: string; status?: string; metadata: { icabbiRequestId?: string } }>;
  metadata: { icabbiRequestIds: string[] };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Unix seconds → ISO-8601 UTC string (undefined-safe). */
export function unixToIso(unix?: number): string | undefined {
  if (typeof unix !== "number" || !Number.isFinite(unix) || unix <= 0) return undefined;
  return new Date(unix * 1000).toISOString();
}

/**
 * Unix seconds → ISO-8601 string **with the offset of `timeZone`**
 * (e.g. "2026-11-13T04:10:00-06:00" for epoch 1794564600 in America/Chicago,
 * where DST ended Nov 1). Returns null if the IANA zone is unknown.
 *
 * Moovex stores unix seconds (absolute time) plus an IANA `timezone` field;
 * the customer's own Make blueprint formats Moovex times "in the trip's
 * `timezone`", so callers speak that local time — never the UTC value.
 */
export function unixToLocalIso(unix: number | undefined, timeZone: string | undefined): string | null {
  if (typeof unix !== "number" || !Number.isFinite(unix) || unix <= 0 || !timeZone) return null;
  try {
    const date = new Date(unix * 1000);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts: Record<string, string> = {};
    for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
    const asUTC = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    let offsetMin = Math.round((asUTC - date.getTime()) / 60000);
    const sign = offsetMin < 0 ? "-" : "+";
    offsetMin = Math.abs(offsetMin);
    const oh = String(Math.floor(offsetMin / 60)).padStart(2, "0");
    const om = String(offsetMin % 60).padStart(2, "0");
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${oh}:${om}`;
  } catch {
    return null;
  }
}

function icabbiRequestIdFromLabels(labels?: MoovexTripLabel[]): string | undefined {
  const hit = (labels ?? []).find((l) => l.key === "ICABBI_REQUEST_ID");
  return hit?.value;
}

function addressName(a?: MoovexAddress): string | undefined {
  return a?.name ?? undefined;
}

// ── Normalizers ──────────────────────────────────────────────────────────────

export function normalizeTrip(raw: MoovexTrip): NormalizedTrip {
  const reservations = (raw.reservations ?? []).map((r) => ({
    id: String(r.id),
    status: r.status,
    metadata: {} as { icabbiRequestId?: string },
  }));
  const driver: NormalizedDriver | undefined = raw.driver
    ? {
        id: raw.driver.id != null ? String(raw.driver.id) : undefined,
        displayName: raw.driver.name,
        isVirtual: raw.driver.isVirtual ?? (raw.driver.id != null ? raw.driver.id <= 0 : undefined),
      }
    : undefined;
  const scheduled = unixToIso(raw.date);
  return {
    tripId: String(raw.id),
    flightNumber: raw.flightNumber,
    pickupLocation: addressName(raw.from),
    dropoffLocation: addressName(raw.to),
    scheduledPickupTime: scheduled,
    scheduledFlightTime: unixToIso(raw.scheduledFlightTime),
    actualFlightTime: unixToIso(raw.actualFlightTime),
    flightStatus: raw.flightStatus,
    timezone: raw.timezone,
    driver,
    reservations,
    metadata: { icabbiRequestIds: [] },
  };
}

export function normalizeReservation(raw: MoovexReservation): NormalizedReservation {
  const from = raw.fromAddress ?? raw.from;
  return {
    id: String(raw.id),
    tripId: raw.tripId != null ? String(raw.tripId) : raw.tripDetails?.id != null ? String(raw.tripDetails.id) : undefined,
    status: raw.status,
    pickupLocation: addressName(from),
    scheduledPickupTime: unixToIso(raw.date),
    plannedPickupTime: unixToIso(raw.tripDetails?.plannedPickupTime),
    timezone: raw.timezone,
    flightNumber: raw.flight?.number,
    airline: raw.flight?.airline,
    flightStatus: raw.flight?.status,
    metadata: {
      icabbiRequestId: raw.metadata?.icabbiRequestId ?? icabbiRequestIdFromLabels(raw.labels),
      icabbiTrackingUrl: raw.metadata?.icabbiTrackingUrl,
    },
  };
}

export function normalizeDriver(raw: MoovexDriver): NormalizedDriver {
  const displayName = raw.displayName ?? ([raw.firstName, raw.lastName].filter(Boolean).join(" ") || undefined);
  return {
    id: raw.id != null ? String(raw.id) : undefined,
    externalId: raw.externalId,
    displayName,
    phone: raw.phone,
    vehicle: raw.availableVehicles?.[0]?.name,
    status: raw.status,
    isVirtual: undefined,
  };
}

// ── Client ───────────────────────────────────────────────────────────────────

export interface MoovexConfig {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

export interface ListParams {
  /** Unix seconds (as string or number). */
  fromDate: string | number;
  toDate: string | number;
  limit?: number;
  page?: number;
  /** Optional server-side flight-number filter (verified against the live API). */
  flightNumber?: string;
}

export interface FlightLookupParams {
  flightNumber: string;
  /** UTC date "YYYY-MM-DD" the flight operates on. */
  date: string;
  /** Optional IATA code (e.g. "CLT") to filter client-side. */
  airport?: string;
  /** Days of padding around the date window (default 1). */
  windowDays?: number;
}

export class MoovexClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly doFetch: typeof fetch;
  private tokenCache: CachedToken | null = null;

  constructor(config: MoovexConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.doFetch = config.fetchImpl ?? ((...args) => fetch(...args));
  }

  /** Authenticate against the client-credentials endpoint; caches the token. */
  async authenticate(force = false): Promise<string> {
    if (!force && this.tokenCache && Date.now() < this.tokenCache.expiresAtMs - TOKEN_REFRESH_BUFFER_MS) {
      return this.tokenCache.token;
    }
    const path = "/api/v1/auth/client";
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ clientId: this.clientId, clientSecret: this.clientSecret }),
      });
    } catch (e) {
      throw new MoovexNetworkError(`authentication request failed: ${asMessage(e)}`, { endpoint: path });
    }
    if (!res.ok) {
      throw new MoovexAuthError(`Moovex authentication failed with HTTP ${res.status}`, { status: res.status, endpoint: path });
    }
    const body = (await res.json().catch(() => null)) as { token?: string; expiredIn?: number } | null;
    const token = body?.token;
    if (!token) {
      throw new MoovexAuthError("Moovex authentication response did not include a token", { endpoint: path });
    }
    const ttlMs = typeof body?.expiredIn === "number" && body.expiredIn > 0 ? body.expiredIn * 1000 : FALLBACK_TOKEN_TTL_MS;
    this.tokenCache = { token, expiresAtMs: Date.now() + Math.min(ttlMs, FALLBACK_TOKEN_TTL_MS) };
    return token;
  }

  /** GET a trip by numeric id. Returns null when the trip does not exist. */
  async getTrip(tripId: number | string): Promise<MoovexTrip | null> {
    const qs = new URLSearchParams();
    qs.set("ids[]", String(tripId));
    qs.set("limit", "1");
    qs.set("page", "1");
    const body = await this.requestJson<MoovexListResponse<MoovexTrip>>(`/api/v1/trips?${qs.toString()}`);
    return body.records?.[0] ?? null;
  }

  /** GET a single reservation by id. Returns null when it does not exist. */
  async getReservation(reservationId: number | string): Promise<MoovexReservation | null> {
    let raw: MoovexReservation | null;
    try {
      raw = await this.requestJson<MoovexReservation>(`/api/v1/reservations/single/${encodeURIComponent(String(reservationId))}`);
    } catch (e) {
      if (e instanceof MoovexNotFoundError) return null;
      throw e;
    }
    if (raw && raw.id == null) {
      // the single-reservation response omits its own id; backfill the requested one
      raw.id = Number(reservationId);
    }
    return raw;
  }

  /** GET a single driver by id. Throws MoovexNotFoundError when absent. */
  async getDriver(driverId: number | string): Promise<MoovexDriver> {
    return this.requestJson<MoovexDriver>(`/api/v1/drivers/single/${encodeURIComponent(String(driverId))}`);
  }

  /** List reservations in a date window (server-paginated). */
  async listReservations(params: ListParams): Promise<MoovexListResponse<MoovexReservation>> {
    const qs = new URLSearchParams({ fromDate: String(params.fromDate), toDate: String(params.toDate) });
    if (params.limit != null) qs.set("limit", String(params.limit));
    if (params.page != null) qs.set("page", String(params.page));
    if (params.flightNumber) qs.set("flightNumber", params.flightNumber);
    return this.requestJson<MoovexListResponse<MoovexReservation>>(`/api/v1/reservations?${qs.toString()}`);
  }

  /** List trips, optionally filtered server-side (e.g. by flightNumber + date window). */
  async listTrips(params: ListParams & { flightNumber?: string }): Promise<MoovexListResponse<MoovexTrip>> {
    const qs = new URLSearchParams({ fromDate: String(params.fromDate), toDate: String(params.toDate) });
    if (params.limit != null) qs.set("limit", String(params.limit));
    if (params.page != null) qs.set("page", String(params.page));
    if (params.flightNumber) qs.set("flightNumber", params.flightNumber);
    return this.requestJson<MoovexListResponse<MoovexTrip>>(`/api/v1/trips?${qs.toString()}`);
  }

  /**
   * Find reservations for a flight on a UTC date. Uses the server-side
   * `flightNumber` filter (verified against the live API: 1 hit for AA1727 in
   * its window) plus optional client-side airport matching on profile and
   * from/to address text. Returns [] when nothing matches.
   */
  async findReservationsByFlight(params: FlightLookupParams): Promise<NormalizedReservation[]> {
    const flightNumber = params.flightNumber.trim().toUpperCase();
    if (!flightNumber) return [];
    const windowDays = params.windowDays ?? 1;
    const dayStart = Date.parse(`${params.date}T00:00:00Z`);
    if (Number.isNaN(dayStart)) {
      throw new MoovexError(`invalid date "${params.date}": expected YYYY-MM-DD`);
    }
    const padMs = windowDays * 86400_000;
    const fromDate = String(Math.floor((dayStart - padMs) / 1000));
    const toDate = String(Math.floor((dayStart + 86400_000 + padMs - 1000) / 1000));
    const page = await this.listReservations({ fromDate, toDate, limit: 50, page: 1, flightNumber });
    const airport = params.airport?.trim().toUpperCase();
    const matches = page.records
      .map(normalizeReservation)
      .filter((r) => (r.flightNumber ?? "").trim().toUpperCase() === flightNumber)
      .filter((r) => {
        if (!airport) return true;
        const raw = page.records.find((x) => String(x.id) === r.id);
        const haystack = [
          raw?.fromAddress?.name,
          raw?.fromAddress?.description,
          raw?.from?.name,
          raw?.from?.description,
          raw?.toAddress?.name,
          raw?.toAddress?.description,
          raw?.to?.name,
          raw?.to?.description,
        ]
          .filter(Boolean)
          .join(" ");
        return haystack.toUpperCase().includes(airport);
      });
    return matches;
  }

  /** Normalized trip lookup (null-safe for missing records). */
  async getTripNormalized(tripId: number | string): Promise<NormalizedTrip | null> {
    const raw = await this.getTrip(tripId);
    return raw ? normalizeTrip(raw) : null;
  }

  /** Normalized reservation lookup. */
  async getReservationNormalized(reservationId: number | string): Promise<NormalizedReservation | null> {
    const raw = await this.getReservation(reservationId);
    return raw ? normalizeReservation(raw) : null;
  }

  /** Normalized driver lookup. */
  async getDriverNormalized(driverId: number | string): Promise<NormalizedDriver> {
    return normalizeDriver(await this.getDriver(driverId));
  }

  /** GET with auth; re-authenticates once on 401. */
  private async requestJson<T>(path: string, retryOn401 = true): Promise<T> {
    const token = await this.authenticate();
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "Authorization-Type": "client",
          Accept: "application/json",
        },
      });
    } catch (e) {
      throw new MoovexNetworkError(`request to ${path} failed: ${asMessage(e)}`, { endpoint: path });
    }
    if (res.status === 401 && retryOn401) {
      await this.authenticate(true);
      return this.requestJson<T>(path, false);
    }
    if (res.status === 404) {
      throw new MoovexNotFoundError(`resource not found: ${path}`, { status: 404, endpoint: path });
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new MoovexAuthError(`Moovex rejected the request to ${path} with HTTP ${res.status}`, { status: res.status, endpoint: path });
      }
      let detail = "";
      try {
        const errBody = (await res.json()) as { error?: string; fields?: Record<string, string> };
        detail = errBody?.error ? `: ${errBody.error}` : "";
        if (errBody?.fields) {
          detail += ` (${Object.entries(errBody.fields).map(([k, v]) => `${k}: ${v}`).join("; ")})`;
        }
      } catch {
        detail = res.status >= 500 ? " (server error)" : "";
      }
      throw new MoovexError(`Moovex API request failed with HTTP ${res.status}${detail}`, { status: res.status, endpoint: path });
    }
    try {
      return (await res.json()) as T;
    } catch (e) {
      throw new MoovexError(`Moovex API returned non-JSON response for ${path}`, { endpoint: path });
    }
  }
}

function asMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
