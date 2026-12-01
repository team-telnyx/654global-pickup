// Unit tests for the get_trip_status tool (Step 4A).
// Fixtures are anonymized shapes of live Moovex/iCabbi responses; tests only.
import test from "node:test";
import assert from "node:assert/strict";
import { executeGetTripStatus } from "../src/tools/get-trip-status.ts";
import { TripStatusService } from "../src/services/trip-status.ts";
import type { ToolRuntime } from "../src/tools/types.ts";
import type { MoovexClient, NormalizedReservation, NormalizedTrip } from "../src/integrations/moovex.ts";
import type { IcabbiClient } from "../src/integrations/icabbi.ts";

function reservation(overrides: Partial<NormalizedReservation> = {}): NormalizedReservation {
  return {
    id: "800001",
    tripId: "900001",
    status: "routed",
    pickupLocation: "Test Hotel Knoxville",
    scheduledPickupTime: "2026-11-12T22:30:00.000Z",
    plannedPickupTime: "2026-11-12T22:30:00.000Z",
    flightNumber: "9E5455",
    airline: "Delta Air Lines",
    flightStatus: "Scheduled",
    metadata: { icabbiRequestId: "10463469" },
    ...overrides,
  };
}

function trip(overrides: Partial<NormalizedTrip> = {}): NormalizedTrip {
  return {
    tripId: "900001",
    flightNumber: "9E5455",
    pickupLocation: "Test Hotel Knoxville",
    dropoffLocation: "McGhee Tyson Airport (TYS)",
    scheduledPickupTime: "2026-11-12T22:30:00.000Z",
    scheduledFlightTime: "2026-11-12T22:25:00.000Z",
    actualFlightTime: "2026-11-12T22:25:00.000Z",
    flightStatus: "Scheduled",
    driver: { id: "1001006", displayName: "Driver One", isVirtual: false },
    reservations: [{ id: "800001", status: "routed", metadata: {} }],
    metadata: { icabbiRequestIds: [] },
    ...overrides,
  };
}

interface StubOpts {
  reservation?: NormalizedReservation | null;
  trip?: NormalizedTrip | null;
  driver?: unknown;
  driverError?: Error;
  icabbiBooking?: unknown;
  icabbiBookingError?: Error;
  icabbiDriver?: unknown;
  reservationError?: Error;
  tripError?: Error;
}

function makeRuntime(opts: StubOpts = {}, tracking?: IcabbiTrackingClient): ToolRuntime {
  const moovex = {
    getReservationNormalized: async () => {
      if (opts.reservationError) throw opts.reservationError;
      return opts.reservation === undefined ? reservation() : opts.reservation;
    },
    getTripNormalized: async () => {
      if (opts.tripError) throw opts.tripError;
      return opts.trip === undefined ? trip() : opts.trip;
    },
    getDriverNormalized: async () => {
      if (opts.driverError) throw opts.driverError;
      return opts.driver ?? { id: "1001006", externalId: "8866", displayName: "Driver One", phone: "5551002000", status: "offline" };
    },
  } as unknown as MoovexClient;
  const icabbi = {
    getBookingById: async () => {
      if (opts.icabbiBookingError) throw opts.icabbiBookingError;
      return opts.icabbiBooking ?? { requestId: "10463469", availableFields: [] };
    },
    getDriverById: async () => {
      if (opts.icabbiDriver === null) throw new Error("Driver not found");
      return opts.icabbiDriver ?? {
        id: 8866,
        ref: "drivera",
        active: "1",
        vehicle: { id: "4046", ref: "TST562", make: "Kia", model: "Carnival", colour: "Black", reg: "CB10774" },
      };
    },
  } as unknown as IcabbiClient;
  return { moovex, icabbi, tripStatus: new TripStatusService(moovex, icabbi, tracking), toolsSecret: "test-secret" };
}

test("successful reservation lookup returns found with live Moovex fields", async () => {
  const res = await executeGetTripStatus({ reservationId: "800001" }, makeRuntime());
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800001");
  assert.equal(body.tripId, "900001");
  assert.equal(body.flightNumber, "9E5455");
  assert.equal(body.scheduledPickupTime, "2026-11-12T22:30:00.000Z");
  assert.equal(body.icabbiRequestId, "10463469");
  assert.equal(body.eta, null);
  assert.equal(body.etaStatus, "unavailable");
  assert.match(body.retrievedAt as string, /^\d{4}-\d{2}-\d{2}T/);
  assert.match((body.sources as Record<string, Record<string, unknown>>).moovex.retrievedAt as string, /^\d{4}/);
});

test("driver and vehicle come from real Moovex + iCabbi data", async () => {
  const res = await executeGetTripStatus({ reservationId: "800001" }, makeRuntime());
  const body = res.body as Record<string, unknown>;
  const driver = body.driver as Record<string, unknown>;
  assert.equal(driver.assigned, true);
  assert.equal(driver.id, "1001006");
  assert.equal(driver.vehicle, "TST562");
  const vehicleDetails = driver.vehicleDetails as Record<string, unknown>;
  assert.equal(vehicleDetails.make, "Kia");
  assert.equal(vehicleDetails.model, "Carnival");
  assert.equal(driver.phoneAvailable, true);
  assert.equal("phone" in driver, false, "driver phone number is never exposed");
  assert.equal(driver.name, null, "driver name is never exposed");
  assert.equal(body.vehicle, "TST562");
});

test("iCabbi booking permission failure preserves Moovex data and reports the limitation", async () => {
  const runtime = makeRuntime({
    icabbiBookingError: new Error("iCabbi API error for /bookings/index/10463469: Please specify your phone number or user account ID"),
  });
  const res = await executeGetTripStatus({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.bookingStatus, null);
  const sources = body.sources as Record<string, Record<string, unknown>>;
  assert.equal(sources.icabbi.ok, false);
  assert.match(sources.icabbi.error as string, /phone number or user account ID/);
  assert.equal(body.requiresHumanAssistance, true);
  // Moovex data survives the iCabbi failure.
  assert.equal(body.tripId, "900001");
  assert.equal(body.scheduledPickupTime, "2026-11-12T22:30:00.000Z");
  assert.equal(body.driver && (body.driver as Record<string, unknown>).assigned, true);
});

test("reservation with no iCabbi request id reports it explicitly", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({ reservation: reservation({ metadata: {} }) }),
  );
  const body = res.body as Record<string, unknown>;
  assert.equal(body.icabbiRequestId, null);
  const sources = body.sources as Record<string, Record<string, unknown>>;
  assert.equal(sources.icabbi.status, "skipped_missing_icabbi_request_id");
  assert.equal(sources.icabbi.ok, false);
});

test("no driver assignment reports driver as unassigned and requests human assistance", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({ trip: trip({ driver: { id: "0", displayName: undefined, isVirtual: true } }) }),
  );
  const body = res.body as Record<string, unknown>;
  const driver = body.driver as Record<string, unknown>;
  assert.equal(driver.assigned, false);
  assert.equal(driver.id, null);
  assert.equal(body.requiresHumanAssistance, true);
});

test("missing vehicle details stay null without invention", async () => {
  const runtime = makeRuntime({ icabbiDriver: { id: 8866, ref: "drivera", active: "1", vehicle: null } });
  const res = await executeGetTripStatus({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  const driver = body.driver as Record<string, unknown>;
  assert.equal(driver.vehicle, null);
  assert.equal(driver.vehicleDetails, null);
  assert.equal(body.vehicle, null);
});

test("unknown reservation id returns not_found without fabricated data", async () => {
  const res = await executeGetTripStatus({ reservationId: "999999" }, makeRuntime({ reservation: null }));
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "not_found");
  const err = body.error as Record<string, unknown>;
  assert.equal(err.code, "not_found");
});

test("unknown trip id returns not_found", async () => {
  const res = await executeGetTripStatus({ tripId: "999999" }, makeRuntime({ trip: null }));
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "not_found");
});

test("trip with a single reservation resolves unambiguously", async () => {
  const res = await executeGetTripStatus({ tripId: "900001" }, makeRuntime());
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800001");
  assert.equal(body.tripId, "900001");
});

test("trip with multiple reservations asks for the reservation id instead of guessing", async () => {
  const res = await executeGetTripStatus(
    { tripId: "900001" },
    makeRuntime({
      trip: trip({
        reservations: [
          { id: "800001", status: "routed", metadata: {} },
          { id: "800002", status: "routed", metadata: {} },
        ],
      }),
    }),
  );
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "multiple_matches");
  assert.equal(body.requiresClarification, true);
  assert.match((body.error as Record<string, unknown>).message as string, /2 reservations/);
});

test("upstream failure surfaces as 502 error, no stale data substitution", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({ reservationError: new Error("auth request failed") }),
  );
  assert.equal(res.httpStatus, 502);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "error");
  assert.equal((body.error as Record<string, unknown>).code, "upstream_error");
});

test("validation: no ids, or non-numeric ids, are rejected with 400", async () => {
  const missing = await executeGetTripStatus({}, makeRuntime());
  assert.equal(missing.httpStatus, 400);
  const badType = await executeGetTripStatus({ reservationId: "abc" }, makeRuntime());
  assert.equal(badType.httpStatus, 400);
  const both = await executeGetTripStatus({ reservationId: "800001", tripId: "900001" }, makeRuntime());
  assert.equal(both.httpStatus, 200, "reservationId takes precedence when both are provided");
});

test("Moovex driver lookup failure records the error and keeps trip assignment", async () => {
  const res = await executeGetTripStatus({ reservationId: "800001" }, makeRuntime({ driverError: new Error("driver api down") }));
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  const driver = body.driver as Record<string, unknown>;
  assert.equal(driver.id, "1001006");
  assert.equal(driver.phoneAvailable, false);
  assert.equal(driver.vehicle, null);
  assert.equal(body.requiresHumanAssistance, true);
});

// ── Timezone + status regressions ────────────────────────────────────────────
// Moovex times are absolute unix seconds; the reservation carries an IANA
// timezone and the agent must speak local time from scheduledPickupTimeLocal.
// 2026-11-12T22:30:00Z = 16:30 CST (-06:00) in America/Chicago.

test("status result exposes local pickup time, timezone, and Moovex status", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({ reservation: reservation({ timezone: "America/Chicago" }) }),
  );
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.scheduledPickupTime, "2026-11-12T22:30:00.000Z");
  assert.equal(body.scheduledPickupTimeLocal, "2026-11-12T16:30:00-06:00");
  assert.equal(body.pickupTimezone, "America/Chicago");
  assert.equal(body.reservationStatus, "routed");
});

test("reservationStatus falls back to the trip's reservation status, never invented", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({
      reservation: reservation({ status: undefined, timezone: undefined }),
      trip: trip({ timezone: "America/Chicago" }),
    }),
  );
  const body = res.body as Record<string, unknown>;
  assert.equal(body.reservationStatus, "routed");
  // local time is derived from the trip's scheduled pickup time in its timezone
  assert.equal(body.scheduledPickupTimeLocal, "2026-11-12T16:30:00-06:00");
  assert.equal(body.pickupTimezone, "America/Chicago");
  assert.equal(body.bookingStatus, null); // booking status only when iCabbi says so
});

// ── Status categories (guide v2 §8 translation) ─────────────────────────────

import type { IcabbiTrackingClient } from "../src/integrations/icabbi-tracking.ts";

function trackingStub(state: string, etaMinutes: number | null = null): IcabbiTrackingClient {
  return {
    poll: async () => ({
      ok: true,
      status: "ok" as const,
      retrievedAt: new Date().toISOString(),
      dispatchStatus: state.toUpperCase(),
      state: state as never,
      etaMinutes,
      driverPosition: null,
      vehicle: { make: "Ford", model: "Transit", colour: "White" },
    }),
  } as unknown as IcabbiTrackingClient;
}

test("statusCategory: routed/new translate to on_file — the raw status is never spoken", async () => {
  const res = await executeGetTripStatus({ reservationId: "800001" }, makeRuntime());
  const body = res.body as Record<string, unknown>;
  assert.equal(body.reservationStatus, "routed");
  assert.equal(body.statusCategory, "on_file");
});

test("statusCategory: canceled trips are reported as canceled for the handoff rule", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({ reservation: reservation({ status: "canceled" }) }),
  );
  const body = res.body as Record<string, unknown>;
  assert.equal(body.statusCategory, "canceled");
});

test("statusCategory: dropped trips are already completed", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({ reservation: reservation({ status: "dropped" }) }),
  );
  const body = res.body as Record<string, unknown>;
  assert.equal(body.statusCategory, "completed");
});

test("statusCategory: follow-on statuses translate to the finishing-current-trip wording", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime({ reservation: reservation({ status: "follow-on" }) }),
  );
  const body = res.body as Record<string, unknown>;
  assert.equal(body.statusCategory, "follow_on");
});

test("statusCategory: live tracking wins — en route with a live ETA", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime(
      { reservation: reservation({ metadata: { icabbiRequestId: "10463469", icabbiTrackingUrl: "https://token.track.taxi/i/token" } }) },
      trackingStub("enroute", 7),
    ),
  );
  const body = res.body as Record<string, unknown>;
  assert.equal(body.etaStatus, "live");
  assert.equal(body.eta, 7);
  assert.equal(body.statusCategory, "en_route");
});

test("statusCategory: arrived tracking state maps to the interim arrived wording category", async () => {
  const res = await executeGetTripStatus(
    { reservationId: "800001" },
    makeRuntime(
      { reservation: reservation({ metadata: { icabbiRequestId: "10463469", icabbiTrackingUrl: "https://token.track.taxi/i/token" } }) },
      trackingStub("arrived"),
    ),
  );
  const body = res.body as Record<string, unknown>;
  assert.equal(body.statusCategory, "arrived");
});
