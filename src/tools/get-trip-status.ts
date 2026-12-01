// Tool: get_trip_status — live trip/dispatch status from Moovex (+ iCabbi
// booking when accessible, + live iCabbi tracking when a link exists).
//
// Rules (customer requirement):
//   • Real production data only; failures are reported, never masked.
//   • eta is populated only when the iCabbi track-my-taxi API itself supplies
//     a positive value; otherwise etaStatus is "unavailable". Scheduled
//     pickup time is never substituted for an ETA.
//   • Driver phone availability is a boolean; the number is never returned.

import {
  toolError,
  type GetTripStatusInput,
  type GetTripStatusResult,
  type ToolHttpResponse,
  type ToolRuntime,
} from "./types.ts";
import type { NormalizedReservation, NormalizedTrip } from "../integrations/moovex.ts";

/** Numeric-id check for reservation/trip ids. */
function isId(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value.trim());
}

function validate(input: unknown): { input: GetTripStatusInput } | { error: string } {
  if (typeof input !== "object" || input === null) return { error: "request body must be a JSON object" };
  const raw = input as Record<string, unknown>;
  const hasReservation = raw.reservationId !== undefined && raw.reservationId !== null;
  const hasTrip = raw.tripId !== undefined && raw.tripId !== null;
  if (!hasReservation && !hasTrip) {
    return { error: "provide reservationId or tripId" };
  }
  if (hasReservation && !isId(raw.reservationId)) {
    return { error: "reservationId must be a numeric id" };
  }
  if (hasTrip && !isId(raw.tripId)) {
    return { error: "tripId must be a numeric id" };
  }
  return {
    input: {
      reservationId: hasReservation ? String(raw.reservationId).trim() : undefined,
      tripId: hasTrip ? String(raw.tripId).trim() : undefined,
    },
  };
}

export async function executeGetTripStatus(input: unknown, runtime: ToolRuntime): Promise<ToolHttpResponse> {
  const validated = validate(input);
  if ("error" in validated) {
    return toolError("invalid_params", validated.error, 400, "get_trip_status");
  }
  const req: GetTripStatusInput = validated.input;

  // Resolve an unambiguous reservation (and its trip when available).
  let reservation: NormalizedReservation | null = null;
  let trip: NormalizedTrip | null = null;

  if (req.reservationId) {
    try {
      reservation = await runtime.moovex.getReservationNormalized(req.reservationId);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        httpStatus: 502,
        body: { tool: "get_trip_status", status: "error", error: { code: "upstream_error", message: `Moovex reservation lookup failed: ${message}` }, retrievedAt: new Date().toISOString() },
      };
    }
    if (!reservation) {
      return {
        httpStatus: 200,
        body: {
          tool: "get_trip_status",
          status: "not_found",
          reservationId: req.reservationId,
          error: { code: "not_found", message: `Moovex reservation ${req.reservationId} not found` },
          retrievedAt: new Date().toISOString(),
        },
      };
    }
    // Trip data (driver assignment) is fetched inside TripStatusService, which
    // records any Moovex trip-lookup failure in sources instead of failing.
  } else if (req.tripId) {
    try {
      trip = await runtime.moovex.getTripNormalized(req.tripId);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        httpStatus: 502,
        body: { tool: "get_trip_status", status: "error", error: { code: "upstream_error", message: `Moovex trip lookup failed: ${message}` }, retrievedAt: new Date().toISOString() },
      };
    }
    if (!trip) {
      return {
        httpStatus: 200,
        body: {
          tool: "get_trip_status",
          status: "not_found",
          tripId: req.tripId,
          error: { code: "not_found", message: `Moovex trip ${req.tripId} not found` },
          retrievedAt: new Date().toISOString(),
        },
      };
    }
    // A trip may hold several reservations; do not pick one silently.
    const reservationIds = (trip.reservations ?? []).map((r) => r.id);
    if (reservationIds.length !== 1) {
      return {
        httpStatus: 200,
        body: {
          tool: "get_trip_status",
          status: reservationIds.length === 0 ? "not_found" : "multiple_matches",
          tripId: trip.tripId,
          flightNumber: trip.flightNumber ?? null,
          error:
            reservationIds.length === 0
              ? { code: "not_found", message: `Trip ${trip.tripId} has no reservations to report on` }
              : {
                  code: "multiple_matches",
                  message: `Trip ${trip.tripId} has ${reservationIds.length} reservations. Ask for the reservation id.`,
                },
          reservations: reservationIds,
          requiresClarification: reservationIds.length > 1,
          retrievedAt: new Date().toISOString(),
        },
      };
    }
    try {
      reservation = await runtime.moovex.getReservationNormalized(reservationIds[0]);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        httpStatus: 502,
        body: { tool: "get_trip_status", status: "error", error: { code: "upstream_error", message: `Moovex reservation lookup failed: ${message}` }, retrievedAt: new Date().toISOString() },
      };
    }
    if (!reservation) {
      return {
        httpStatus: 200,
        body: {
          tool: "get_trip_status",
          status: "not_found",
          tripId: trip.tripId,
          reservationId: reservationIds[0],
          error: { code: "not_found", message: `Moovex reservation ${reservationIds[0]} not found` },
          retrievedAt: new Date().toISOString(),
        },
      };
    }
  } else {
    return toolError("invalid_params", "provide reservationId or tripId", 400, "get_trip_status");
  }

  // Combined Moovex + iCabbi status (real calls, honest error reporting).
  const combined = await runtime.tripStatus.getCombinedTripStatus(reservation, { trip });

  const bookingReadable = combined.sources.icabbi.ok && combined.booking != null;
  const requiresHumanAssistance = combined.errors.length > 0 || !combined.driver;

  const result: GetTripStatusResult = {
    tool: "get_trip_status",
    status: "found",
    reservationId: combined.reservationId,
    tripId: combined.tripId,
    flightNumber: combined.flight.number,
    pickupLocation: reservation.pickupLocation ?? trip?.pickupLocation ?? null,
    dropoffLocation: null,
    scheduledPickupTime: combined.scheduledPickupTime,
    scheduledPickupTimeLocal: combined.scheduledPickupTimeLocal,
    pickupTimezone: combined.pickupTimezone,
    reservationStatus: combined.reservationStatus,
    statusCategory: combined.statusCategory,
    bookingStatus: combined.bookingStatus,
    icabbiRequestId: combined.icabbiRequestId,
    driver: combined.driver
      ? {
          id: combined.driver.id,
          // Driver names are internal dispatch data — the AI agent gets the id
          // only, so it can reference the driver without exposing PII.
          name: null,
          vehicle: combined.driver.vehicle,
          vehicleDetails: combined.driver.vehicleDetails,
          phoneAvailable: combined.driver.phone != null,
          assigned: true,
          sources: combined.driver.sources,
        }
      : {
          id: null,
          name: null,
          vehicle: null,
          vehicleDetails: null,
          phoneAvailable: null,
          assigned: false,
          sources: [],
        },
    vehicle: combined.driver?.vehicle ?? null,
    // Live ETA only when iCabbi's tracking API supplies one; never estimated.
    eta: combined.eta,
    etaStatus: combined.etaStatus,
    etaSource: combined.etaSource,
    tracking: combined.tracking
      ? {
          ok: combined.tracking.ok,
          status: combined.tracking.status,
          ...(combined.tracking.error ? { error: combined.tracking.error } : {}),
          dispatchStatus: combined.tracking.dispatchStatus,
          state: combined.tracking.state,
          driverPosition: combined.tracking.driverPosition,
          vehicle: combined.tracking.vehicle,
          retrievedAt: combined.tracking.retrievedAt,
        }
      : null,
    requiresHumanAssistance,
    sources: {
      moovex: combined.sources.moovex,
      icabbi: combined.sources.icabbi,
    },
    retrievedAt: combined.retrievedAt,
  };

  if (!bookingReadable && combined.bookingError) {
    result.sources.icabbi.error = combined.bookingError;
  }

  return { httpStatus: 200, body: result };
}
