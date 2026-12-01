// Tool: confirm_curbside — the Step 5A curbside handoff.
//
// Guide v2 §3 (staging) and the customer's Make.com Curb Side Flow: when the
// crew confirms they are physically at the pickup spot, this tool asks Make to
// trigger the release that dispatch used to do manually (iCabbi curbside
// extra "C" + driver SMS in production; read-only + simulated Slack in the
// dedicated test scenario 7061473).
//
// Honesty rules enforced here:
//   • CURBSIDE_RELEASE_LIVE gates real release semantics; MAKE_CURBSIDE_TEST_MODE
//     (server-side only) separately authorizes TEST submissions to the
//     dedicated test webhook while the release flag is still false. When both
//     are off, the tool returns release_disabled WITHOUT calling Make.
//   • A 2xx from Make means nothing by itself: the body must match the
//     documented contract. The TEST contract ({"status":"ok","test":true})
//     yields accepted_test with test:true, driverNotified:false and NO release
//     wording — a simulated response proves nothing real happened, even when
//     the live flag is on.
//   • Canceled/dropped trips, trips without a real driver, and (in live mode)
//     repeated releases (iCabbi extra "C") are blocked BEFORE any webhook call.
//   • Failures are reported, never masked.

import { CURBSIDE_RELEASE_LIVE, GENERIC_STAGING_ARRIVAL_SAY, ACTIVE_AIRPORTS } from "../data/airports.ts";
import { categorizeTripStatus } from "../services/trip-status.ts";
import { IcabbiTrackingClient } from "../integrations/icabbi-tracking.ts";
import {
  toolError,
  type ConfirmCurbsideInput,
  type ConfirmCurbsideResult,
  type ToolHttpResponse,
  type ToolRuntime,
} from "./types.ts";

function validate(input: unknown): { input: ConfirmCurbsideInput } | { error: string } {
  if (typeof input !== "object" || input === null) return { error: "request body must be a JSON object" };
  const raw = input as Record<string, unknown>;
  // Telnyx webhook tools null-fill every declared body parameter, so an
  // absent field can arrive as null (or an empty string) rather than being
  // omitted. Treat null/undefined/whitespace-only as "not provided".
  const provided = (v: unknown): boolean =>
    v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");
  if (!provided(raw.reservationId) && !provided(raw.tripId)) {
    return { error: "reservationId or tripId is required (from find_crew_trip)" };
  }
  // Accept the numeric id either way it arrives: a digits-only string (as the
  // tool schema declares) or a JSON number (models often emit it bare).
  // Anything else — a flight number, a non-integer, a negative value — is
  // rejected: a flight number must never be silently treated as an id.
  const numeric = (v: unknown): boolean =>
    (typeof v === "string" && /^\d+$/.test(v.trim())) ||
    (typeof v === "number" && Number.isInteger(v) && v > 0);
  if (provided(raw.reservationId) && !numeric(raw.reservationId)) {
    return { error: "reservationId must be a numeric id (digits only) from find_crew_trip, not the flight number" };
  }
  if (provided(raw.tripId) && !numeric(raw.tripId)) {
    return { error: "tripId must be a numeric id (digits only) from find_crew_trip, not the flight number" };
  }
  return {
    input: {
      reservationId: provided(raw.reservationId) ? String(raw.reservationId).trim() : undefined,
      tripId: provided(raw.tripId) ? String(raw.tripId).trim() : undefined,
    },
  };
}

/** Find an active staging airport by code appearing in a location string. */
function airportFromLocation(location: string | null | undefined) {
  if (!location) return null;
  for (const a of ACTIVE_AIRPORTS) {
    if (!a.staging) continue;
    if (new RegExp(`\\b${a.code}\\b`).test(location.toUpperCase())) return a;
  }
  return null;
}

/**
 * Guide-verbatim arrival line for the airport, resolved from the trip's
 * pickup/dropoff text. Falls back to the generic staging line.
 */
function arrivalSayFor(trip: { pickupLocation?: string; dropoffLocation?: string } | null): string {
  const airport =
    airportFromLocation(trip?.pickupLocation) ?? airportFromLocation(trip?.dropoffLocation);
  return airport?.staging?.arrivalSay ?? GENERIC_STAGING_ARRIVAL_SAY;
}

export async function executeConfirmCurbside(
  rawInput: unknown,
  runtime: ToolRuntime,
): Promise<ToolHttpResponse> {
  const check = validate(rawInput);
  if ("error" in check) {
    return toolError("invalid_params", check.error, 400, "confirm_curbside");
  }
  const req = check.input;
  const now = () => new Date().toISOString();
  const base = {
    tool: "confirm_curbside" as const,
    reservationId: req.reservationId ?? null,
    tripId: req.tripId ?? null,
    retrievedAt: now(),
    source: "654 Global Airport Crew Pickup Guide v2 + Make.com curbside webhook",
  };

  // Gate 1: neither live release nor authorized test mode → no upstream calls.
  // CURBSIDE_RELEASE_LIVE stays false until the go-live decision; test mode is
  // a separate, operator-only server-side switch (MAKE_CURBSIDE_TEST_MODE).
  const releaseLive = runtime.curbsideReleaseLive ?? CURBSIDE_RELEASE_LIVE;
  const testMode = runtime.makeCurbsideTestMode === true;
  if (!releaseLive && !testMode) {
    const body: ConfirmCurbsideResult = {
      ...base,
      status: "release_disabled",
      test: false,
      driverNotified: false,
      message:
        "Curbside release is not live on this line yet. Tell the crew honestly that dispatch must be contacted through their crew office.",
      statusCategory: "unknown",
      driverAssigned: null,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
    };
    return { httpStatus: 200, body };
  }

  // Gate 2: Make.com configuration must exist before anything else happens.
  if (!runtime.makeCurbside) {
    const body: ConfirmCurbsideResult = {
      ...base,
      status: "config_error",
      test: false,
      driverNotified: false,
      message:
        "The curbside release integration is not configured. Tell the crew honestly that dispatch must be contacted through their crew office.",
      statusCategory: "unknown",
      driverAssigned: null,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
    };
    return { httpStatus: 200, body };
  }

  // Resolve the reservation (and its trip) from real Moovex data.
  let reservation = null;
  try {
    if (req.reservationId) {
      reservation = await runtime.moovex.getReservationNormalized(req.reservationId);
      if (reservation == null && req.tripId) {
        const trip = await runtime.moovex.getTripNormalized(req.tripId);
        const first = trip?.reservations?.[0];
        if (first) reservation = await runtime.moovex.getReservationNormalized(first.id);
      }
    } else if (req.tripId) {
      const trip = await runtime.moovex.getTripNormalized(req.tripId);
      const first = trip?.reservations?.[0];
      if (first) reservation = await runtime.moovex.getReservationNormalized(first.id);
    }
  } catch (e) {
    const body: ConfirmCurbsideResult = {
      ...base,
      status: "upstream_error",
      test: false,
      driverNotified: false,
      message: "Could not look up the trip right now. Hand the crew to dispatch through their crew office.",
      statusCategory: "unknown",
      driverAssigned: null,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
      error: `Moovex lookup failed: ${(e as Error).message}`,
    };
    return { httpStatus: 502, body };
  }
  if (reservation == null) {
    const body: ConfirmCurbsideResult = {
      ...base,
      status: "not_found",
      test: false,
      driverNotified: false,
      message: "The trip could not be found. Ask the crew to double-check the flight number, or hand off to dispatch.",
      statusCategory: "unknown",
      driverAssigned: null,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
    };
    return { httpStatus: 200, body };
  }

  const tripId = reservation.tripId ?? req.tripId ?? null;
  // Live tracking (when a link exists) is the most current signal.
  let tracking: { ok: boolean; state: string } | null = null;
  const trackingUrl = reservation.metadata?.icabbiTrackingUrl;
  if (trackingUrl) {
    try {
      const poll = await (runtime.icabbiTracking ?? new IcabbiTrackingClient()).poll(trackingUrl);
      if (poll) tracking = { ok: poll.ok, state: poll.state };
    } catch {
      // Tracking unavailability never blocks the gate — the reservation
      // status is still real data.
    }
  }
  const statusCategory = categorizeTripStatus(reservation.status ?? null, tracking);
  if (statusCategory === "canceled" || statusCategory === "completed" || statusCategory === "no_show") {
    const body: ConfirmCurbsideResult = {
      ...base,
      tripId,
      reservationId: reservation.id,
      status: "blocked_status",
      test: false,
      driverNotified: false,
      message:
        statusCategory === "canceled"
          ? "The trip shows canceled; the release cannot be triggered. Hand the crew to dispatch — a canceled status can be a data error."
          : "That trip already happened, so there is nothing to release. Never offer it as an upcoming pickup.",
      statusCategory,
      driverAssigned: null,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
    };
    return { httpStatus: 200, body };
  }

  // Driver gate: only a real, assigned driver may be called in.
  let trip: import("../integrations/moovex.ts").NormalizedTrip | null = null;
  try {
    if (tripId) trip = await runtime.moovex.getTripNormalized(tripId);
  } catch (e) {
    const body: ConfirmCurbsideResult = {
      ...base,
      reservationId: reservation.id,
      status: "upstream_error",
      test: false,
      driverNotified: false,
      message: "Could not look up the trip right now. Hand the crew to dispatch through their crew office.",
      statusCategory,
      driverAssigned: null,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
      error: `Moovex trip lookup failed: ${(e as Error).message}`,
    };
    return { httpStatus: 502, body };
  }
  const driver = trip?.driver;
  const driverAssigned = Boolean(
    driver && driver.id && driver.id !== "0" && driver.isVirtual !== true,
  );
  if (!driverAssigned) {
    const body: ConfirmCurbsideResult = {
      ...base,
      tripId,
      reservationId: reservation.id,
      status: "no_driver_assigned",
      test: false,
      driverNotified: false,
      message: "No driver is assigned to this trip. Offer dispatch through the crew office instead of a release.",
      statusCategory,
      driverAssigned: false,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
    };
    return { httpStatus: 200, body };
  }

  // Dedupe gate (read-only, best-effort, live mode only): iCabbi extra "C"
  // already present means the release was already triggered once. Errors here
  // never block the call — the Make side is the authoritative filter
  // (customer decision). In TEST mode this check is skipped so test
  // submissions always exercise the dedicated test webhook (test mode never
  // performs a real release, so there is nothing to dedupe).
  const icabbiRequestId = reservation.metadata?.icabbiRequestId;
  if (!testMode && icabbiRequestId) {
    try {
      const booking = await runtime.icabbi.getBookingById(icabbiRequestId);
      if (booking?.extrasIds?.map((x) => x.toUpperCase()).includes("C")) {
        const body: ConfirmCurbsideResult = {
          ...base,
          tripId,
          reservationId: reservation.id,
          status: "already_notified",
          test: false,
          driverNotified: false,
          message:
            "The curbside release was already triggered for this trip. Say the driver has already been called in from the staging area.",
          statusCategory,
          driverAssigned: true,
          makeHttpStatus: null,
          arrivalSay: GENERIC_STAGING_ARRIVAL_SAY,
          airportCode: null,
          stagingArea: null,
        };
        return { httpStatus: 200, body };
      }
    } catch {
      // iCabbi unavailability never blocks the release.
    }
  }

  // Trigger the Make.com webhook with {tripId, token, key}.
  let token: string;
  try {
    token = await runtime.moovex.authenticate();
  } catch (e) {
    const body: ConfirmCurbsideResult = {
      ...base,
      tripId,
      reservationId: reservation.id,
      status: "upstream_error",
      test: false,
      driverNotified: false,
      message: "The release could not be triggered right now. Hand the crew to dispatch through their crew office.",
      statusCategory,
      driverAssigned: true,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
      error: `Moovex authentication failed: ${(e as Error).message}`,
    };
    return { httpStatus: 502, body };
  }
  let makeResult;
  try {
    makeResult = await runtime.makeCurbside.trigger({ tripId: String(tripId ?? ""), token, key: runtime.makeCurbsideKey ?? "" });
  } catch (e) {
    const body: ConfirmCurbsideResult = {
      ...base,
      tripId,
      reservationId: reservation.id,
      status: "upstream_error",
      test: false,
      driverNotified: false,
      message: "The release could not be triggered right now. Hand the crew to dispatch through their crew office.",
      statusCategory,
      driverAssigned: true,
      makeHttpStatus: null,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
      error: `Make.com call failed: ${(e as Error).message}`,
    };
    return { httpStatus: 502, body };
  }
  if (!makeResult.ok) {
    const body: ConfirmCurbsideResult = {
      ...base,
      tripId,
      reservationId: reservation.id,
      status: "make_error",
      test: false,
      driverNotified: false,
      message:
        "The curbside release was not accepted. Do not claim the driver was notified; hand the crew to dispatch through their crew office.",
      statusCategory,
      driverAssigned: true,
      makeHttpStatus: makeResult.httpStatus,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
      error: makeResult.error,
    };
    return { httpStatus: 502, body };
  }

  // Contract validation. A 2xx alone means nothing — the body must match the
  // documented contract before the result is trusted.
  //   TEST contract (dedicated test scenario 7061473): {"status":"ok","test":true}
  //   Production contract (Curb Side Flow 5693243):    {"status":"ok"}
  let parsed: { status?: unknown; test?: unknown } | null = null;
  if (makeResult.body) {
    try {
      const candidate = JSON.parse(makeResult.body);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) parsed = candidate;
    } catch {
      // Non-JSON body → contract mismatch below.
    }
  }
  const okStatus = parsed?.status === "ok";
  const testFlag = parsed?.test === true;

  // Simulated acceptance: the webhook self-identified as the TEST scenario.
  // This NEVER surfaces release wording or an ETA — not even when the live
  // flag is on — because a simulated response proves nothing real happened.
  if (okStatus && testFlag) {
    const body: ConfirmCurbsideResult = {
      ...base,
      tripId,
      reservationId: reservation.id,
      status: "accepted_test",
      test: true,
      driverNotified: false,
      message:
        "TEST MODE: the dedicated Make.com test webhook accepted a SIMULATED release request. No real driver was contacted, released, or dispatched. Do not tell the crew their driver is on the way; offer dispatch through their crew office.",
      statusCategory,
      driverAssigned: true,
      makeHttpStatus: makeResult.httpStatus,
      arrivalSay: null,
      airportCode: null,
      stagingArea: null,
    };
    return { httpStatus: 200, body };
  }

  // Real acceptance: only the production contract, only when the release flag
  // is live. Anything else is a contract mismatch — never a success.
  if (okStatus && !testFlag && releaseLive) {
    const airport = airportFromLocation(trip?.pickupLocation) ?? airportFromLocation(trip?.dropoffLocation);
    const say = arrivalSayFor(trip);
    const body: ConfirmCurbsideResult = {
      ...base,
      tripId,
      reservationId: reservation.id,
      status: "accepted",
      test: false,
      // A webhook acceptance is still NOT proof a driver was contacted,
      // released, or dispatched — say only what the guide's line claims.
      driverNotified: false,
      message: "The release request was accepted. Read the arrivalSay line exactly; never claim more happened.",
      statusCategory,
      driverAssigned: true,
      makeHttpStatus: makeResult.httpStatus,
      arrivalSay: say,
      airportCode: airport?.code ?? null,
      stagingArea: airport?.staging?.area ?? null,
    };
    return { httpStatus: 200, body };
  }

  const body: ConfirmCurbsideResult = {
    ...base,
    tripId,
    reservationId: reservation.id,
    status: "contract_mismatch",
    test: false,
    driverNotified: false,
    message:
      "The webhook response did not match the documented contract. Do not claim the driver was notified or released; hand the crew to dispatch through their crew office.",
    statusCategory,
    driverAssigned: true,
    makeHttpStatus: makeResult.httpStatus,
    arrivalSay: null,
    airportCode: null,
    stagingArea: null,
    error: "response body did not match the documented contract (test: {\"status\":\"ok\",\"test\":true}; production: {\"status\":\"ok\"})",
  };
  return { httpStatus: 502, body };
}
