// Shared types and helpers for the 654 Global AI-agent tool layer (Step 4A).
//
// Tools are exposed as POST /tools/<name> endpoints on the Edge Function.
// Responses are flat JSON objects (easy to register later as Telnyx AI
// Assistant webhook tools): business outcome in `status`, data fields at the
// top level, freshness in `retrievedAt`, provenance in `source`/`sources`.
//
// Real-data rules enforced here:
//   • Every value comes from a live Moovex/iCabbi response or the customer's
//     airport guide — never invented.
//   • Missing data is null with an explicit status; upstream failures are
//     reported, never masked with stale or synthetic data.
//   • No passenger names, driver phone numbers, or credentials appear in tool
//     responses or logs.

export const TOOL_NAMES = [
  "find_crew_trip",
  "get_trip_status",
  "get_pickup_instructions",
  "confirm_curbside",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** Structured tool-level error, used for 4xx/5xx HTTP responses. */
export interface ToolErrorBody {
  error: {
    code:
      | "unauthorized"
      | "invalid_json"
      | "invalid_params"
      | "not_found"
      | "method_not_allowed"
      | "upstream_error"
      | "internal_error";
    message: string;
  };
  tool?: ToolName;
}

export interface ToolHttpResponse {
  httpStatus: 200 | 400 | 401 | 404 | 405 | 500 | 502;
  body: unknown;
}

export function toolError(
  code: ToolErrorBody["error"]["code"],
  message: string,
  httpStatus: ToolHttpResponse["httpStatus"],
  tool?: ToolName,
): ToolHttpResponse {
  return { httpStatus, body: { tool, error: { code, message } } };
}

// ── Tool 1: find_crew_trip ───────────────────────────────────────────────────

export interface FindCrewTripInput {
  flightNumber: string;
  pickupDate?: string;
  location?: string;
  pickupType?: "airport" | "hotel";
}

export interface CandidateReservation {
  reservationId: string;
  tripId: string | null;
  pickupLocation: string | null;
  dropoffLocation: string | null;
  scheduledPickupTime: string | null;
  /**
   * Local pickup time with the reservation's UTC offset (e.g.
   * "2026-11-13T04:10:00-06:00") — this is the time the caller speaks/hears.
   */
  scheduledPickupTimeLocal: string | null;
  /** IANA timezone from Moovex (e.g. "America/Chicago"). */
  pickupTimezone: string | null;
  /** Raw Moovex reservation status (e.g. "routed", "canceled", "dropped"). */
  reservationStatus: string | null;
  /** Guide-translated status category — speak from this, never the raw status. */
  statusCategory:
    | "on_file"
    | "en_route"
    | "arrived"
    | "follow_on"
    | "canceled"
    | "completed"
    | "no_show"
    | "unknown";
}

export interface FindCrewTripResult {
  tool: "find_crew_trip";
  status: "found" | "multiple_matches" | "not_found" | "error";
  reservationId: string | null;
  tripId: string | null;
  flightNumber: string;
  pickupLocation: string | null;
  dropoffLocation: string | null;
  scheduledPickupTime: string | null;
  scheduledPickupTimeLocal: string | null;
  pickupTimezone: string | null;
  /** Raw Moovex reservation status — the agent must not invent statuses. */
  reservationStatus: string | null;
  /** Guide-translated status category — speak from this, never the raw status. */
  statusCategory:
    | "on_file"
    | "en_route"
    | "arrived"
    | "follow_on"
    | "canceled"
    | "completed"
    | "no_show"
    | "unknown";
  /**
   * Airline-code alias handling (guide: HA tracks under AS, TE can mean AA,
   * 9E can mean DL). Populated when the spoken code found nothing and an
   * alias resolved the reservation.
   */
  airlineAlias: { requested: string; used: string } | null;
  /**
   * The stored flight-number form actually matched: set when a leading-zero
   * variant (or alias) resolved the reservation (e.g. caller says AA525,
   * Moovex stores AA0525). Null when the spoken form matched exactly.
   */
  flightNumberMatched: string | null;
  requiresClarification: boolean;
  clarificationQuestion: string | null;
  candidates: CandidateReservation[];
  dateWindow: { from: string; to: string };
  retrievedAt: string;
  source: "moovex";
}

// ── Tool 2: get_trip_status ──────────────────────────────────────────────────

export interface GetTripStatusInput {
  reservationId?: string;
  tripId?: string;
}

export interface TripStatusDriverInfo {
  id: string | null;
  /** Driver name as stored in Moovex — never exposed in AI-facing tool responses. */
  name: string | null;
  /** iCabbi vehicle ref (e.g. plate-style ref "TYS562"). */
  vehicle: string | null;
  vehicleDetails: { make: string | null; model: string | null; colour: string | null; reg: string | null } | null;
  /** Boolean only — the phone number itself is never exposed to the agent. */
  phoneAvailable: boolean | null;
  assigned: boolean;
  sources: Array<"moovex" | "icabbi">;
}

export interface GetTripStatusResult {
  tool: "get_trip_status";
  status: "found" | "not_found" | "multiple_matches" | "error";
  reservationId: string | null;
  tripId: string | null;
  flightNumber: string | null;
  pickupLocation: string | null;
  dropoffLocation: string | null;
  scheduledPickupTime: string | null;
  /** Local pickup time with offset — the value the caller should be told. */
  scheduledPickupTimeLocal: string | null;
  /** IANA timezone from Moovex (e.g. "America/Chicago"). */
  pickupTimezone: string | null;
  /** Raw Moovex reservation status (e.g. "routed", "canceled", "dropped"). */
  reservationStatus: string | null;
  /** Guide-translated status category — speak from this, never the raw status. */
  statusCategory:
    | "on_file"
    | "en_route"
    | "arrived"
    | "follow_on"
    | "canceled"
    | "completed"
    | "no_show"
    | "unknown";
  /** Real iCabbi booking status when the booking is readable; otherwise null. */
  bookingStatus: string | null;
  icabbiRequestId: string | null;
  driver: TripStatusDriverInfo | null;
  vehicle: string | null;
  /** Live ETA in minutes — only when the iCabbi tracking API supplies one. */
  eta: number | null;
  etaStatus: "live" | "unavailable";
  /** Source of the live ETA, when present. */
  etaSource: string | null;
  /** Live tracking snapshot (PII-free) when Moovex provided a tracking link. */
  tracking: {
    ok: boolean;
    status: string;
    error?: string;
    dispatchStatus: string | null;
    state: string;
    driverPosition: { lat: number; lng: number; lastUpdated: string | null } | null;
    vehicle: { make: string | null; model: string | null; colour: string | null } | null;
    retrievedAt: string;
  } | null;
  requiresHumanAssistance: boolean;
  sources: {
    moovex: { ok: boolean; retrievedAt: string; status: string; error?: string };
    icabbi: { ok: boolean; retrievedAt: string; status: string; error?: string };
  };
  retrievedAt: string;
}

// ── Tool 3: get_pickup_instructions ──────────────────────────────────────────

export interface GetPickupInstructionsInput {
  airportCode: string;
  airline?: string;
}

export interface GetPickupInstructionsResult {
  tool: "get_pickup_instructions";
  status: "active" | "discontinued" | "unknown";
  message?: string;
  airportCode: string;
  airportName: string | null;
  airline: string | null;
  /** Full conversational instruction: standard location + airline variation. */
  pickupInstructions: string | null;
  pickupLocation: string | null;
  /** Long walking routes (MEM), one step per array entry, in order. */
  walkingRouteSteps: string[] | null;
  /** What to say when the crew is lost partway along the walking route. */
  walkingRouteRecoverySay: string | null;
  stagingRequired: boolean;
  crewMustConfirmCurbsideBeforeCallIn: boolean;
  stagingArea: string | null;
  /**
   * Verbatim release line once the crew is confirmed curbside — null until
   * the Step 5A curbside integration is live (never claim a release before).
   */
  stagingArrivalSay: string | null;
  /** Call-ahead note (DEN): dispatch alerts the driver; no staging lot. */
  callAheadNote: string | null;
  waitingTimeMinutes: number | null;
  /** What the waiting time is based on, when present (e.g. gate arrival). */
  waitingTimeBasis: string | null;
  hotelWaitMinutes: number | null;
  timeZone: string | null;
  specialNotes: string[];
  /**
   * Not-serviced airports only: if a trip IS found in the system, hand off to
   * a live agent — never turn the crew away.
   */
  handOffIfTripFound?: boolean;
  requiresHumanAssistance: boolean;
  source: string;
}

// ── Tool 4: confirm_curbside (Step 5A) ───────────────────────────────────────

export interface ConfirmCurbsideInput {
  /** Numeric reservationId from find_crew_trip (preferred). Digits only — never the flight number. */
  reservationId?: string;
  /** Numeric tripId from find_crew_trip when no reservationId is available. Digits only — never the flight number. */
  tripId?: string;
}

export interface ConfirmCurbsideResult {
  tool: "confirm_curbside";
  status:
    | "accepted"
    | "accepted_test"
    | "contract_mismatch"
    | "release_disabled"
    | "config_error"
    | "not_found"
    | "blocked_status"
    | "no_driver_assigned"
    | "already_notified"
    | "make_error"
    | "upstream_error";
  reservationId: string | null;
  tripId: string | null;
  /** Plain-language guidance for the agent (what may honestly be said next). */
  message?: string;
  /**
   * True when the Make.com webhook self-identified as the TEST scenario
   * (contract: {"status":"ok","test":true}). Test responses are simulated
   * only — never treat them as a real release.
   */
  test: boolean;
  /**
   * Always false. No response — not even an accepted one — proves a driver
   * was actually contacted, released, or dispatched. This field can never
   * become true without independent verification.
   */
  driverNotified: boolean;
  /** Guide-translated category at the moment of the request. */
  statusCategory:
    | "on_file"
    | "en_route"
    | "arrived"
    | "follow_on"
    | "canceled"
    | "completed"
    | "no_show"
    | "unknown";
  driverAssigned: boolean | null;
  /** HTTP status the Make.com webhook returned (null when it was not called). */
  makeHttpStatus: number | null;
  /**
   * Guide-verbatim line the agent may speak once a REAL release is accepted —
   * null unless the release is live (CURBSIDE_RELEASE_LIVE), the webhook was
   * accepted, and the response was NOT a simulated test response. A test
   * response (accepted_test) must never produce release wording or an ETA.
   */
  arrivalSay: string | null;
  airportCode: string | null;
  stagingArea: string | null;
  /** Upstream error detail for diagnostics (never credentials). */
  error?: string;
  retrievedAt: string;
  source: string;
}

// ── Dispatch contract ────────────────────────────────────────────────────────

export type ToolHandler = (input: unknown, runtime: ToolRuntime) => Promise<ToolHttpResponse>;

export interface ToolRuntime {
  moovex: MoovexClient;
  icabbi: IcabbiClient;
  tripStatus: TripStatusService;
  /** Bearer token required on tool requests. Unset = all tool calls rejected. */
  toolsSecret?: string;
  /**
   * Step 5A: configured Make.com curbside client (holds the dedicated webhook
   * URL and key). Unset = confirm_curbside reports config_error and never
   * calls out.
   */
  makeCurbside?: MakeCurbsideClient;
  /** Webhook key, passed through to the Make.com trigger call. */
  makeCurbsideKey?: string;
  /**
   * Step 5A TEST MODE (server-side authorization): set MAKE_CURBSIDE_TEST_MODE=1
   * as an Edge secret to allow the tool to submit releases to the dedicated
   * TEST webhook while CURBSIDE_RELEASE_LIVE is still false. Never exposed to
   * callers — only the operator can enable it, and it changes nothing in the
   * real world (the test scenario is simulated-only).
   */
  makeCurbsideTestMode?: boolean;
  /** Injectable live-tracking client (tests); default constructs a real one. */
  icabbiTracking?: IcabbiTrackingClient;
  /**
   * Test-only override for the CURBSIDE_RELEASE_LIVE flag. Production code
   * leaves it undefined so the data-file default applies.
   */
  curbsideReleaseLive?: boolean;
}

// Imported after the interfaces above to avoid circular type clutter.
import type { MoovexClient } from "../integrations/moovex.ts";
import type { IcabbiClient } from "../integrations/icabbi.ts";
import type { TripStatusService } from "../services/trip-status.ts";
import type { MakeCurbsideClient } from "../integrations/make-curbside.ts";
import type { IcabbiTrackingClient } from "../integrations/icabbi-tracking.ts";
