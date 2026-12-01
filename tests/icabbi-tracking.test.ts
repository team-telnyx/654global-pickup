// Unit tests: iCabbi track-my-taxi live tracking client + TripStatusService
// integration. No network I/O — fetch is stubbed in every test.

import test from "node:test";
import assert from "node:assert/strict";

import { IcabbiTrackingClient } from "../src/integrations/icabbi-tracking.ts";
import { IcabbiClient } from "../src/integrations/icabbi.ts";
import { MoovexClient, type NormalizedReservation, type NormalizedTrip } from "../src/integrations/moovex.ts";
import { TripStatusService } from "../src/services/trip-status.ts";

const TRACK_URL = "https://9GIEHQFSAD.track.taxi/i/9GIEHQFSAD";

/** Fetch stub returning a canned response. */
function fetchJson(status: number, body: unknown, contentType = "application/json") {
  return (async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": contentType },
    })) as unknown as typeof fetch;
}

const RESERVATION: NormalizedReservation = {
  id: "1168574",
  tripId: "1176590",
  status: "routed",
  pickupLocation: "Test Airport",
  scheduledPickupTime: "2026-11-12T22:30:00.000Z",
  plannedPickupTime: "2026-11-12T22:30:00.000Z",
  flightNumber: "9E5455",
  metadata: { icabbiRequestId: "10463469", icabbiTrackingUrl: TRACK_URL },
};

const TRIP: NormalizedTrip = {
  tripId: "1176590",
  flightNumber: "9E5455",
  scheduledPickupTime: "2026-11-12T22:30:00.000Z",
  reservations: [{ id: "1168574", status: "routed", metadata: {} }],
  metadata: { icabbiRequestIds: ["10463469"] },
  driver: { id: "1001006", displayName: "Test Driver" },
};

function makeMoovex(): MoovexClient {
  return {
    getReservationNormalized: async () => RESERVATION,
    getTripNormalized: async () => TRIP,
    getDriverNormalized: async () => ({
      id: "1001006",
      displayName: "Test Driver",
      phone: "5551002000",
      externalId: "ICB-DRV-1",
    }),
  } as unknown as MoovexClient;
}

function makeIcabbi(): IcabbiClient {
  return {
    getBookingById: async () => null,
    getDriverById: async () => {
      throw new Error("driver lookup not exercised in this test");
    },
  } as unknown as IcabbiClient;
}

// ── Client behavior ──────────────────────────────────────────────────────────

test("tracking poll maps a live ENROUTE payload with iCabbi-supplied ETA", async () => {
  const client = new IcabbiTrackingClient({
    fetchImpl: fetchJson(200, {
      status: "ENROUTE",
      eta: 7,
      driver: {
        id: "drv-1",
        name: "Should Not Leak",
        photo: "https://x/img.png",
        phone: "555-0100",
        lat: 35.2201,
        lng: -80.94373,
        lat_lng_last_updated: 1794535800,
        vehicle: { make: "Toyota", model: "Sienna", colour: "White", plate: "ABC123" },
      },
      address: { formatted: "CLT", lat: 35.22, lng: -80.94 },
      destination: { lat: 35.226, lng: -80.842 },
    }),
  });
  const r = await client.poll(TRACK_URL);
  assert.equal(r.ok, true);
  assert.equal(r.status, "ok");
  assert.equal(r.dispatchStatus, "ENROUTE");
  assert.equal(r.state, "enroute");
  assert.equal(r.etaMinutes, 7);
  assert.deepEqual(r.driverPosition, { lat: 35.2201, lng: -80.94373, lastUpdated: new Date(1794535800 * 1000).toISOString() });
  assert.deepEqual(r.vehicle, { make: "Toyota", model: "Sienna", colour: "White" });
  // PII is stripped
  assert.equal("name" in (r as object), false);
  assert.ok(!JSON.stringify(r).includes("Should Not Leak"));
  assert.ok(!JSON.stringify(r).includes("555-0100"));
  assert.ok(!JSON.stringify(r).includes("ABC123"));
  assert.ok(!JSON.stringify(r).includes("img.png"));
});

test("tracking poll does not invent an ETA when the API omits one", async () => {
  const client = new IcabbiTrackingClient({
    fetchImpl: fetchJson(200, {
      status: "ENROUTE",
      driver: { lat: 35.2, lng: -80.9, lat_lng_last_updated: 0 },
    }),
  });
  const r = await client.poll(TRACK_URL);
  assert.equal(r.ok, true);
  assert.equal(r.etaMinutes, null);
  // a real position with an unknown last-update is reported honestly
  assert.deepEqual(r.driverPosition, { lat: 35.2, lng: -80.9, lastUpdated: null });
  // zero coordinates are not a position and are dropped entirely
  const zeroClient = new IcabbiTrackingClient({
    fetchImpl: fetchJson(200, { status: "ENROUTE", driver: { lat: 0, lng: 0, lat_lng_last_updated: 1794535800 } }),
  });
  assert.equal((await zeroClient.poll(TRACK_URL)).driverPosition, null);
});

test("tracking poll rejects non-positive and non-numeric ETA values", async () => {
  const client = new IcabbiTrackingClient({ fetchImpl: fetchJson(200, { status: "ENROUTE", eta: 0 }) });
  assert.equal((await client.poll(TRACK_URL)).etaMinutes, null);
  const client2 = new IcabbiTrackingClient({ fetchImpl: fetchJson(200, { status: "ENROUTE", eta: "nope" }) });
  assert.equal((await client.poll(TRACK_URL)).etaMinutes, null);
});

test("tracking poll maps every dispatch status", async () => {
  const cases: Array<[string, string]> = [
    ["NEW", "new"],
    ["ARRIVED", "arrived"],
    ["MADECONTACT", "passenger_contacted"],
    ["DROPPINGOFF", "dropping_off"],
    ["NOSHOW", "no_show"],
    ["COMPLETED", "completed"],
    ["CANCELLED_BY_PASSENGER", "cancelled"],
    ["WEIRD", "unknown"],
  ];
  for (const [raw, expected] of cases) {
    const client = new IcabbiTrackingClient({ fetchImpl: fetchJson(200, { status: raw }) });
    const r = await client.poll(TRACK_URL);
    assert.equal(r.state, expected, `${raw} -> ${expected}`);
    assert.equal(r.dispatchStatus, raw);
  }
});

test("tracking poll reports an expired tracking session honestly", async () => {
  const client = new IcabbiTrackingClient({ fetchImpl: fetchJson(200, { status: 404, message: "Booking not found" }) });
  const r = await client.poll(TRACK_URL);
  assert.equal(r.ok, false);
  assert.equal(r.status, "booking_not_found");
  assert.match(r.error ?? "", /Booking not found/);
  assert.equal(r.etaMinutes, null);
});

test("tracking poll recognizes the error envelope on an HTTP 404 status", async () => {
  // Live behavior: HTTP 404 with a JSON error envelope in the body.
  const client = new IcabbiTrackingClient({ fetchImpl: fetchJson(404, { status: 404, message: "Booking not found" }) });
  const r = await client.poll(TRACK_URL);
  assert.equal(r.ok, false);
  assert.equal(r.status, "booking_not_found");
  assert.match(r.error ?? "", /Booking not found/);
  assert.equal(r.etaMinutes, null);
});

test("tracking poll reports non-JSON responses as unavailable", async () => {
  const client = new IcabbiTrackingClient({ fetchImpl: fetchJson(200, "<!DOCTYPE html><html></html>", "text/html") });
  const r = await client.poll(TRACK_URL);
  assert.equal(r.ok, false);
  assert.equal(r.status, "unavailable");
});

test("tracking poll reports HTTP errors and network failures", async () => {
  const errClient = new IcabbiTrackingClient({ fetchImpl: fetchJson(500, "boom", "text/html") });
  assert.equal((await errClient.poll(TRACK_URL)).status, "error");
  const netClient = new IcabbiTrackingClient({ fetchImpl: (async () => { throw new Error("dns fail"); }) as unknown as typeof fetch });
  const r = await netClient.poll(TRACK_URL);
  assert.equal(r.status, "error");
  assert.match(r.error ?? "", /dns fail/);
  // the tracking token never leaks into errors
  assert.ok(!JSON.stringify(r).includes("9GIEHQFSAD"));
});

test("tracking poll rejects malformed URLs without a fetch", async () => {
  let called = false;
  const client = new IcabbiTrackingClient({
    fetchImpl: (async () => {
      called = true;
      throw new Error("should not fetch");
    }) as unknown as typeof fetch,
  });
  const r = await client.poll("");
  assert.equal(r.ok, false);
  assert.equal(r.status, "error");
  assert.equal(called, false);
});

// ── Service integration ──────────────────────────────────────────────────────

function makeService(fetchImpl: typeof fetch): TripStatusService {
  return new TripStatusService(
    makeMoovex(),
    makeIcabbi(),
    new IcabbiTrackingClient({ fetchImpl }),
  );
}

test("combined status exposes live tracking and a real ETA when the poll succeeds", async () => {
  const service = makeService(
    fetchJson(200, {
      status: "ENROUTE",
      eta: 9,
      driver: { lat: 35.22, lng: -80.94, lat_lng_last_updated: 1794535800, vehicle: { make: "Toyota", model: "Sienna", colour: "White" } },
    }),
  );
  const status = await service.getCombinedTripStatus(RESERVATION, { trip: TRIP });
  assert.equal(status.tracking?.ok, true);
  assert.equal(status.tracking?.dispatchStatus, "ENROUTE");
  assert.equal(status.eta, 9);
  assert.equal(status.etaStatus, "live");
  assert.equal(status.etaSource, "icabbi-track-my-taxi");
  assert.ok(status.tracking?.retrievedAt);
  // driver position is live data, never a name
  assert.equal(status.tracking?.driverPosition?.lat, 35.22);
  assert.ok(!JSON.stringify(status.tracking).includes("Test Driver"));
});

test("combined status keeps eta unavailable when the tracking session expired", async () => {
  const service = makeService(fetchJson(200, { status: 404, message: "Booking not found" }));
  const status = await service.getCombinedTripStatus(RESERVATION, { trip: TRIP });
  assert.equal(status.tracking?.ok, false);
  assert.equal(status.tracking?.status, "booking_not_found");
  assert.equal(status.eta, null);
  assert.equal(status.etaStatus, "unavailable");
  assert.equal(status.etaSource, null);
  // a tracking failure is not a combined-source failure: Moovex stays ok
  assert.equal(status.sources.moovex.ok, true);
});

test("combined status without a tracking url has no tracking data and no invented ETA", async () => {
  const service = makeService(fetchJson(200, { status: "ENROUTE", eta: 5 }));
  const noTrack: NormalizedReservation = { ...RESERVATION, metadata: { icabbiRequestId: "10463469" } };
  const status = await service.getCombinedTripStatus(noTrack, { trip: TRIP });
  assert.equal(status.tracking, null);
  assert.equal(status.eta, null);
  assert.equal(status.etaStatus, "unavailable");
  assert.equal(status.etaSource, null);
});
