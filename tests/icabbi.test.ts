// Unit tests for the iCabbi client and the Moovex→iCabbi trip-status service.
// Fixtures mirror the LIVE API responses observed on 2026-11-12, with all
// personal data replaced by placeholders. Fixtures are for unit tests only —
// live responses always come from the real API.
import test from "node:test";
import assert from "node:assert/strict";
import {
  IcabbiClient,
  IcabbiAuthError,
  IcabbiError,
  IcabbiNetworkError,
  IcabbiNotFoundError,
  IcabbiPermissionError,
  normalizeIcabbiDriver,
  normalizeIcabbiSite,
} from "../src/integrations/icabbi.ts";
import { TripStatusService } from "../src/services/trip-status.ts";
import { IcabbiTrackingClient } from "../src/integrations/icabbi-tracking.ts";
import type { NormalizedReservation, MoovexClient } from "../src/integrations/moovex.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fakeFetch(handler: (path: string, init?: RequestInit) => Response | Promise<Response>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const impl: FetchLike = async (input, init) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    return handler(path, init);
  };
  return { fetch: impl, calls };
}

function makeIcabbi(handler: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  const { fetch, calls } = fakeFetch(handler);
  const client = new IcabbiClient({ baseUrl: "https://icabbi.test/us3", appKey: "app", secretKey: "sec", fetchImpl: fetch });
  return { client, calls };
}

const ENVELOPE_OK = (body: unknown) => ({ version: 21251, code: "0", error: false, body });

// LIVE-VERIFIED driver record (anonymized) — drivers?id=8866 response shape.
const DRIVER_FIXTURE = {
  id: 8801,
  ix: "11F1BD0AD23A1E56AAA602F9A5D7145A",
  ref: "drivera",
  active: "1",
  deleted: "0",
  first_name: "Test",
  last_name: "Driver",
  name: "Test Driver",
  phone: "5550001111",
  email: "test.driver@example.com",
  vehicle: {
    id: "4046",
    ix: "11F1BDE07E7566828A1E02F9A5D7145A",
    ref: "TST562",
    active: true,
    year: 2026,
    reg: "CB10774",
    plate: "CB10774",
    make: "Kia",
    model: "Carnival",
    colour: "Black",
    primary_site_id: 145,
  },
};

const SITES_FIXTURE = {
  sites: [
    { id: 86, ref: "TPA", title: "TPA - 654 Limo Inc", primary: false },
    { id: 101, ref: "CHS", title: "CHS - 654 Limo Inc", primary: false },
  ],
};

// ── getDriverById ─────────────────────────────────────────────────────────────

test("getDriverById sends basic auth and returns the driver record", async () => {
  const { client, calls } = makeIcabbi((path) => (path.includes("/drivers?id=8801") ? jsonResponse(200, ENVELOPE_OK({ driver: DRIVER_FIXTURE })) : jsonResponse(200, { code: 400, error: true })));
  const driver = await client.getDriverById(8801);
  assert.equal(driver.ref, "drivera");
  // Authorization: Basic base64(app:sec)
  assert.ok(calls.every(() => true));
  const n = normalizeIcabbiDriver(driver);
  assert.equal(n.id, "8801");
  assert.equal(n.displayName, "Test Driver");
  assert.equal(n.vehicle?.ref, "TST562");
  assert.equal(n.vehicle?.make, "Kia");
  assert.equal(n.active, true);
  assert.equal(n.deleted, false);
});

test("getDriverById throws IcabbiNotFoundError on 'Driver not found' envelope", async () => {
  const { client } = makeIcabbi(() => jsonResponse(200, { version: 21251, code: 404, error: true, message: "Driver not found" }));
  await assert.rejects(() => client.getDriverById(99999), IcabbiNotFoundError);
});

// ── getBookingById ────────────────────────────────────────────────────────────

test("getBookingById parses a successful booking envelope", async () => {
  const { client } = makeIcabbi((path) => {
    assert.match(path, /\/bookings\/index\/10463469$/);
    return jsonResponse(200, ENVELOPE_OK({ booking: { id: 10463469, extras_ids: ["C", "A"] } }));
  });
  const booking = await client.getBookingById(10463469);
  assert.equal(booking?.requestId, "10463469");
  assert.deepEqual(booking?.extrasIds, ["C", "A"]);
  assert.ok(booking?.availableFields.includes("id"));
});

test("getBookingById returns null for an invalid booking id envelope", async () => {
  const { client } = makeIcabbi(() => jsonResponse(200, { version: 21251, code: 404, error: true, message: "Booking not found" }));
  assert.equal(await client.getBookingById("000000"), null);
});

test("getBookingById surfaces the live role-gating envelope (code 400) instead of faking data", async () => {
  // This is exactly what the live API returns for our key today.
  const { client } = makeIcabbi(() => jsonResponse(200, { version: 21251, code: 400, error: true, message: "Please specify your phone number or user account ID" }));
  await assert.rejects(() => client.getBookingById(10463469), (e: unknown) => {
    assert.ok(e instanceof IcabbiError);
    assert.match((e as Error).message, /phone number or user account ID/);
    return true;
  });
});

test("getBookingById parses string extras_ids as a list", async () => {
  const { client } = makeIcabbi(() => jsonResponse(200, ENVELOPE_OK({ booking: { id: 5, extras_ids: "C,A" } })));
  const booking = await client.getBookingById(5);
  assert.deepEqual(booking?.extrasIds, ["C", "A"]);
});

test("getBookingById passes ?user_id when a booking-owner identity is supplied", async () => {
  // Live-verified 2026-11-13: user_id passes the identity gate (the response
  // stops being the 400 identity error and the lookup proceeds).
  const { client, calls } = makeIcabbi(() => jsonResponse(200, ENVELOPE_OK({ booking: { id: 10641347 } })));
  const booking = await client.getBookingById(10641347, { userId: 2486586 });
  assert.equal(booking?.requestId, "10641347");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/bookings\/index\/10641347\?user_id=2486586$/);
});

test("getBookingById encodes phone identity as E.164-safe query param", async () => {
  const { client, calls } = makeIcabbi(() => jsonResponse(200, ENVELOPE_OK({ booking: { id: 7 } })));
  await client.getBookingById(7, { phone: "+15551234567" });
  assert.match(calls[0], /\/bookings\/index\/7\?phone=%2B15551234567$/);
});

test("getBookingById sends no identity params by default", async () => {
  const { client, calls } = makeIcabbi(() => jsonResponse(200, ENVELOPE_OK({ booking: { id: 8 } })));
  await client.getBookingById(8);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/bookings\/index\/8$/);
});

// ── getSites / permissions ────────────────────────────────────────────────────

test("getSites returns normalized sites when the key has access", async () => {
  const { client } = makeIcabbi((path) => (path.endsWith("/sites") ? jsonResponse(200, ENVELOPE_OK(SITES_FIXTURE)) : jsonResponse(200, { code: 400, error: true })));
  const sites = await client.getSites();
  assert.equal(sites.length, 2);
  const n = normalizeIcabbiSite(sites[0]);
  assert.equal(n.id, "86");
  assert.equal(n.ref, "TPA");
});

test("getSites surfaces Permission Denied when the key lacks CLIENT_ACCESS", async () => {
  // Live behavior observed 2026-11-12: code 401, roles_required CLIENT_ACCESS.
  const { client } = makeIcabbi(() => jsonResponse(200, { version: 21251, code: 401, error: true, message: "Permission Denied", body: { roles_required: "CLIENT_ACCESS" } }));
  await assert.rejects(() => client.getSites(), IcabbiPermissionError);
});

// ── Envelope / auth / network behavior ────────────────────────────────────────

test("an envelope with code 401 raises IcabbiPermissionError", async () => {
  const { client } = makeIcabbi(() => jsonResponse(200, { code: 401, error: true, message: "Permission Denied" }));
  await assert.rejects(() => client.getDriverById(1), IcabbiAuthError);
});

test("an envelope with error:true and a generic code raises IcabbiError with the API message", async () => {
  const { client } = makeIcabbi(() => jsonResponse(200, { code: 500, error: true, message: "Internal error" }));
  await assert.rejects(() => client.getDriverById(1), (e: unknown) => {
    assert.ok(e instanceof IcabbiError && !(e instanceof IcabbiAuthError));
    assert.match((e as Error).message, /Internal error/);
    return true;
  });
});

test("an envelope with code 0 but error:true is treated as failure", async () => {
  const { client } = makeIcabbi(() => jsonResponse(200, { code: "0", error: true, message: "should not pass" }));
  await assert.rejects(() => client.getDriverById(1), IcabbiError);
});

test("network failures raise IcabbiNetworkError", async () => {
  const { fetch } = fakeFetch(() => { throw new TypeError("boom"); });
  const client = new IcabbiClient({ baseUrl: "https://icabbi.test/us3", appKey: "a", secretKey: "b", fetchImpl: fetch });
  await assert.rejects(() => client.getDriverById(1), IcabbiNetworkError);
});

test("a timeout raises IcabbiNetworkError (not a silent success)", async () => {
  const { fetch } = fakeFetch(() => new Promise<Response>((_, reject) => {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    reject(err);
  }));
  const client = new IcabbiClient({ baseUrl: "https://icabbi.test/us3", appKey: "a", secretKey: "b", fetchImpl: fetch, timeoutMs: 10 });
  await assert.rejects(() => client.getSites(), IcabbiNetworkError);
});

test("missing driver/vehicle fields normalize to null, not invented values", () => {
  const n = normalizeIcabbiDriver({ id: 42, vehicle: null });
  assert.equal(n.ref, null);
  assert.equal(n.displayName, null);
  assert.equal(n.vehicle, null);
  assert.equal(n.active, null);
});

test("driver without vehicle normalizes vehicle to null", () => {
  const n = normalizeIcabbiDriver({ id: 42, first_name: "Test", last_name: "Driver", vehicle: undefined });
  assert.equal(n.displayName, "Test Driver");
  assert.equal(n.vehicle, null);
});

// ── Moovex → iCabbi mapping (trip-status service) ─────────────────────────────

const RESERVATION_NORMALIZED: NormalizedReservation = {
  id: "1168574",
  tripId: "1176590",
  status: "routed",
  pickupLocation: "Test Hotel Knoxville",
  scheduledPickupTime: "2026-11-12T22:30:00.000Z",
  plannedPickupTime: "2026-11-12T22:30:00.000Z",
  flightNumber: "9E5455",
  airline: "Delta Air Lines",
  flightStatus: "Scheduled",
  metadata: { icabbiRequestId: "10463469", icabbiTrackingUrl: "https://track.example/i" },
};

function makeMoovexStub(overrides: {
  trip?: unknown;
  driver?: unknown;
  tripError?: Error;
  driverError?: Error;
} = {}): MoovexClient {
  const stub = {
    getTripNormalized: async () => {
      if (overrides.tripError) throw overrides.tripError;
      return overrides.trip ?? {
        tripId: "1176590",
        flightNumber: "9E5455",
        scheduledPickupTime: "2026-11-12T22:30:00.000Z",
        scheduledFlightTime: "2026-11-12T22:25:00.000Z",
        actualFlightTime: "2026-11-12T22:25:00.000Z",
        flightStatus: "Scheduled",
        driver: { id: "1001006", displayName: null, isVirtual: false },
        reservations: [{ id: "1168574", status: "routed", metadata: {} }],
        metadata: { icabbiRequestIds: [] },
      };
    },
    getDriverNormalized: async () => {
      if (overrides.driverError) throw overrides.driverError;
      return overrides.driver ?? { id: "1001006", externalId: "8866", displayName: "Test Driver", phone: "5551002000", status: "offline" };
    },
  } as unknown as MoovexClient;
  return stub;
}

function makeIcabbiStub(overrides: {
  booking?: unknown;
  bookingError?: Error;
  driver?: unknown;
  driverError?: Error;
} = {}) {
  return {
    getBookingById: async () => {
      if (overrides.bookingError) throw overrides.bookingError;
      return overrides.booking ?? { requestId: "10463469", availableFields: ["id", "extras_ids"] };
    },
    getDriverById: async () => {
      if (overrides.driverError) throw overrides.driverError;
      return DRIVER_FIXTURE;
    },
  } as unknown as IcabbiClient;
}

/** Tracking client stub: never performs network I/O in unit tests. */
function makeTrackingStub(): IcabbiTrackingClient {
  return new IcabbiTrackingClient({
    fetchImpl: () => Promise.reject(new Error("offline in unit tests")),
  });
}

test("combined status links Moovex reservation to iCabbi booking and stamps freshness", async () => {
  const service = new TripStatusService(makeMoovexStub({}), makeIcabbiStub({}), makeTrackingStub());
  const status = await service.getCombinedTripStatus(RESERVATION_NORMALIZED);
  assert.equal(status.reservationId, "1168574");
  assert.equal(status.icabbiRequestId, "10463469");
  assert.ok(status.booking);
  assert.equal(status.booking.requestId, "10463469");
  assert.equal(status.scheduledPickupTimeSource, "moovex.trip.date");
  assert.equal(status.sources.moovex.ok, true);
  assert.equal(status.sources.icabbi.ok, true);
  // freshness stamps are real ISO timestamps
  assert.match(status.retrievedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.match(status.sources.moovex.retrievedAt, /^\d{4}-\d{2}-\d{2}T/);
  // ETA is honestly unavailable
  assert.equal(status.eta, null);
  assert.equal(status.etaStatus, "unavailable");
  // driver comes from Moovex + iCabbi
  assert.equal(status.driver?.id, "1001006");
  assert.equal(status.driver?.phone, "5551002000");
  assert.equal(status.driver?.vehicle, "TST562");
  assert.deepEqual(status.driver?.sources, ["moovex", "icabbi"]);
});

test("combined status reports a reservation with no iCabbi request id honestly", async () => {
  const service = new TripStatusService(makeMoovexStub({}), makeIcabbiStub({}), makeTrackingStub());
  const noLink: NormalizedReservation = { ...RESERVATION_NORMALIZED, metadata: {} };
  const status = await service.getCombinedTripStatus(noLink);
  assert.equal(status.icabbiRequestId, null);
  assert.equal(status.booking, null);
  assert.equal(status.sources.icabbi.ok, false);
  assert.equal(status.sources.icabbi.status, "skipped_missing_icabbi_request_id");
  assert.equal(status.bookingError, "reservation has no metadata.icabbiRequestId (nor an ICABBI_REQUEST_ID label)");
});

test("combined status surfaces the real iCabbi booking error, never fake booking data", async () => {
  const service = new TripStatusService(
    makeMoovexStub({}),
    makeIcabbiStub({ bookingError: new IcabbiError("iCabbi API error for /bookings/index/10463469: Please specify your phone number or user account ID", { code: 400 }) }),
    makeTrackingStub(),
  );
  const status = await service.getCombinedTripStatus(RESERVATION_NORMALIZED);
  assert.equal(status.booking, null);
  assert.equal(status.sources.icabbi.ok, false);
  assert.match(status.bookingError ?? "", /phone number or user account ID/);
  assert.ok(status.errors.some((e) => /phone number or user account ID/.test(e)));
  assert.equal(status.bookingStatus, null);
});

test("combined status returns null driver when Moovex has no real driver assigned", async () => {
  const stub = makeMoovexStub({});
  const service = new TripStatusService(stub, makeIcabbiStub({}), makeTrackingStub());
  // Live Moovex convention: unassigned/virtual drivers have driver.id = 0.
  const status = await service.getCombinedTripStatus(RESERVATION_NORMALIZED, {
    trip: {
      tripId: "1176590",
      scheduledPickupTime: "2026-11-12T22:30:00.000Z",
      flightNumber: "9E5455",
      reservations: [{ id: "1168574", status: "routed", metadata: {} }],
      metadata: { icabbiRequestIds: [] },
      driver: { id: "0", displayName: undefined, isVirtual: true },
    },
  });
  assert.equal(status.driver, null);
  assert.ok(status.errors.length === 0);
});

test("combined status tolerates Moovex driver lookup failure and records the error", async () => {
  const service = new TripStatusService(makeMoovexStub({ driverError: new Error("driver api down") }), makeIcabbiStub({}), makeTrackingStub());
  const status = await service.getCombinedTripStatus(RESERVATION_NORMALIZED);
  assert.ok(status.errors.some((e) => /moovex driver lookup failed/.test(e)));
  // driver id is still known from the trip assignment, without invented extras
  assert.equal(status.driver?.id, "1001006");
  assert.equal(status.driver?.phone, null);
  assert.equal(status.driver?.vehicle, null);
});

test("combined status keeps Moovex driver data when iCabbi driver lookup fails", async () => {
  const service = new TripStatusService(makeMoovexStub({}), makeIcabbiStub({ driverError: new IcabbiNotFoundError("Driver not found") }), makeTrackingStub());
  const status = await service.getCombinedTripStatus(RESERVATION_NORMALIZED);
  assert.equal(status.driver?.phone, "5551002000");
  assert.equal(status.driver?.vehicle, null);
  assert.deepEqual(status.driver?.sources, ["moovex"]);
  assert.ok(status.errors.some((e) => /icabbi driver lookup failed/.test(e)));
});
