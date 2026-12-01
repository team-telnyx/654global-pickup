// Unit tests for the Moovex client — fixtures mirror the live API shapes
// (observed 2026-11-12), with all personal data replaced by placeholders.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MoovexClient,
  MoovexAuthError,
  MoovexError,
  MoovexNotFoundError,
  normalizeDriver,
  normalizeReservation,
  normalizeTrip,
  unixToIso,
  unixToLocalIso,
} from "../src/integrations/moovex.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Fake fetch that records calls and replays scripted responses. */
function fakeFetch(handler: (path: string, init?: RequestInit) => Response | Promise<Response>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const impl: FetchLike = ((input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    return Promise.resolve(handler(path, init));
  });
  return { fetch: impl, calls };
}

const AUTH_RESPONSE = { token: "tok_test_123", expiredIn: 3600 };

function makeClient(responses: (path: string) => Response | Promise<Response>) {
  const { fetch, calls } = fakeFetch(responses);
  const client = new MoovexClient({
    baseUrl: "https://api.moovex.test",
    clientId: "cid",
    clientSecret: "csecret",
    fetchImpl: fetch,
  });
  return { client, calls };
}

// ── Fixtures (anonymized from live observations) ─────────────────────────────

const TRIP_FIXTURE = {
  records: [
    {
      id: 900001,
      date: 1794612960,
      timezone: "America/New_York",
      status: "new",
      seats: 2,
      type: "normal",
      profiles: ["American Airlines (AA) - CLT - manifest"],
      stops: [],
      flightNumber: "AA1727",
      airline: "American Airlines",
      scheduledFlightTime: 1794619560,
      actualFlightTime: 1794619560,
      flightStatus: "Scheduled",
      from: { name: "Charlotte Marriott Test South", lat: 35.15, lng: -80.83 },
      to: { name: "Charlotte Douglas Intl Airport", lat: 35.22, lng: -80.94 },
      reservationsCount: 2,
      reservations: [
        { id: 800001, status: "routed", seats: 1, date: 1794612960, dateType: "pick" },
        { id: 800002, status: "new", seats: 1, date: 1794612960, dateType: "pick" },
      ],
      driver: { id: 700001, name: "Driver One", isVirtual: false },
    },
  ],
  page: 1,
  limit: 1,
  totalResults: 1,
  totalPages: 1,
};

const RESERVATION_FIXTURE = {
  id: 800001,
  date: 1794612960,
  timezone: "America/New_York",
  status: "routed",
  seats: 1,
  type: "quick",
  from: { name: "Charlotte Marriott Test South", lat: 35.15, lng: -80.83 },
  to: { name: "Charlotte Douglas Intl Airport", description: "5501 Josh Birmingham Pkwy", lat: 35.22, lng: -80.94 },
  tripId: 900001,
  labels: [{ key: "ICABBI_REQUEST_ID", value: "99001", type: "details" }],
  flight: { number: "AA1727", airline: "American Airlines", scheduledTime: 1794619560, actualTime: 1794619560, status: "Scheduled", relevantTimeType: "departure" },
  metadata: { icabbiRequestId: "99001", icabbiTrackingUrl: "https://track.example/i" },
  tripDetails: { id: 900001, status: "new", plannedPickupTime: 1794612960, plannedDropTime: 1794614566 },
};

const DRIVER_FIXTURE = {
  firstName: "Test",
  lastName: "Driver",
  displayName: "Test Driver",
  phone: "5552000123",
  status: "offline",
  currentVehicleId: 500,
  availableVehicles: [{ id: 500, name: "TEST123" }],
  externalId: "8001",
};

// ── Auth ─────────────────────────────────────────────────────────────────────

test("authenticate posts client credentials and caches the token", async () => {
  const { client, calls } = makeClient(() => jsonResponse(200, AUTH_RESPONSE));
  const t1 = await client.authenticate();
  assert.equal(t1, "tok_test_123");
  const t2 = await client.authenticate();
  assert.equal(t2, "tok_test_123");
  // only one auth call thanks to the cache
  assert.equal(calls.filter((c) => c.includes("/auth/client")).length, 1);
});

test("authenticate reports failures as MoovexAuthError", async () => {
  const { client } = makeClient(() => jsonResponse(401, { error: "invalid credentials" }));
  await assert.rejects(() => client.authenticate(), MoovexAuthError);
});

test("client re-authenticates once when a request gets a 401", async () => {
  let authCalls = 0;
  const { client, calls } = makeClient((path) => {
    if (path.startsWith("/api/v1/auth/client")) {
      authCalls++;
      return jsonResponse(200, AUTH_RESPONSE);
    }
    // first data call uses an expired token, second succeeds
    return jsonResponse(authCalls >= 2 ? 200 : 401, authCalls >= 2 ? TRIP_FIXTURE : {});
  });
  const trip = await client.getTrip(900001);
  assert.ok(trip);
  assert.equal(authCalls, 2);
  assert.equal(calls.filter((c) => c.includes("/auth/client")).length, 2);
});

// ── Trip ─────────────────────────────────────────────────────────────────────

test("getTrip uses the ids[] query and returns records[0]", async () => {
  const { client, calls } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(200, TRIP_FIXTURE)));
  const trip = await client.getTrip(900001);
  assert.equal(trip?.id, 900001);
  assert.match(calls.at(-1) ?? "", /\/api\/v1\/trips\?ids%5B%5D=900001&limit=1&page=1/);
});

test("getTrip returns null when records are empty (trip not found)", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(200, { records: [], page: 1, limit: 1, totalResults: 0, totalPages: 0 })));
  assert.equal(await client.getTrip(999999), null);
});

test("getTrip surfaces 5xx as MoovexError", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(502, { error: "bad gateway" })));
  await assert.rejects(() => client.getTrip(1), (e: unknown) => {
    assert.ok(e instanceof MoovexError && !(e instanceof MoovexAuthError));
    assert.equal((e as MoovexError).status, 502);
    return true;
  });
});

test("getTrip wraps network failures as MoovexNetworkError", async () => {
  const { fetch } = fakeFetch(() => { throw new TypeError("boom"); });
  const client = new MoovexClient({ baseUrl: "https://api.moovex.test", clientId: "a", clientSecret: "b", fetchImpl: fetch });
  await assert.rejects(
    () => client.getTrip(1),
    (e: unknown) => {
      // auth succeeds, the data request fails at network level
      assert.equal(e instanceof Error, true);
      assert.equal((e as Error).name, "MoovexNetworkError");
      return true;
    },
  );
});

// ── Reservation ──────────────────────────────────────────────────────────────

test("getReservation reads metadata.icabbiRequestId", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(200, RESERVATION_FIXTURE)));
  const res = await client.getReservation(800001);
  assert.equal(res?.metadata?.icabbiRequestId, "99001");
  assert.equal(res?.metadata?.icabbiTrackingUrl, "https://track.example/i");
});

test("getReservation returns null on 404", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(404, { error: "not found" })));
  assert.equal(await client.getReservation(424242), null);
});

// ── Driver ───────────────────────────────────────────────────────────────────

test("getDriver returns the raw driver record", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(200, DRIVER_FIXTURE)));
  const driver = await client.getDriver(700001);
  assert.equal(driver.firstName, "Test");
  assert.equal(driver.availableVehicles?.[0]?.name, "TEST123");
});

test("getDriver throws MoovexNotFoundError on 404", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(404, { error: "not found" })));
  await assert.rejects(() => client.getDriver(1), MoovexNotFoundError);
});

// ── Pagination ───────────────────────────────────────────────────────────────

test("listReservations sends unix-seconds window and pagination params", async () => {
  const { client, calls } = makeClient((path) =>
    path.includes("/auth/client")
      ? jsonResponse(200, AUTH_RESPONSE)
      : jsonResponse(200, { records: [RESERVATION_FIXTURE], page: 1, limit: 1, totalResults: 1, totalPages: 1 }),
  );
  const page = await client.listReservations({ fromDate: 1794528000, toDate: 1794700799, limit: 1, page: 1 });
  assert.equal(page.records.length, 1);
  assert.equal(page.totalResults, 1);
  assert.match(calls.at(-1) ?? "", /limit=1&page=1/);
});

test("listReservations reports validation problems from the API", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(400, { error: "validation failed", fields: { fromDate: "fromDate must be a unix-seconds number" } })));
  await assert.rejects(() => client.listReservations({ fromDate: "oops", toDate: 1794700799 }), (e: unknown) => {
    assert.ok(e instanceof MoovexError);
    assert.match((e as Error).message, /fromDate/);
    return true;
  });
});

// ── Flight lookup ────────────────────────────────────────────────────────────

test("findReservationsByFlight matches flightNumber server-side and airport client-side", async () => {
  const { client, calls } = makeClient((path) => {
    if (path.includes("/auth/client")) return jsonResponse(200, AUTH_RESPONSE);
    const url = new URL(`https://x${path}`);
    assert.equal(url.searchParams.get("flightNumber"), "AA1727");
    assert.ok(Number(url.searchParams.get("fromDate")) <= Date.parse("2026-11-13T00:00:00Z") / 1000 - 80000);
    return jsonResponse(200, {
      records: [
        RESERVATION_FIXTURE,
        { ...RESERVATION_FIXTURE, id: 800002, from: { name: "Test Hotel Elsewhere" }, toAddress: { name: "Other Airport", description: "Some other airport address" }, to: { name: "Some Other Airport", description: "Elsewhere entirely" } },
      ],
      page: 1,
      limit: 50,
      totalResults: 2,
      totalPages: 1,
    });
  });
  const hits = await client.findReservationsByFlight({ flightNumber: " aa1727 ", date: "2026-11-13", airport: "Charlotte Douglas Intl Airport" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "800001");
  assert.ok(calls.some((c) => c.includes("flightNumber=AA1727")));
});

test("findReservationsByFlight returns [] for unknown flights", async () => {
  const { client } = makeClient((path) => (path.includes("/auth/client") ? jsonResponse(200, AUTH_RESPONSE) : jsonResponse(200, { records: [], page: 1, limit: 50, totalResults: 0, totalPages: 0 })));
  assert.deepEqual(await client.findReservationsByFlight({ flightNumber: "XX0000", date: "2026-11-13" }), []);
});

test("findReservationsByFlight rejects malformed dates", async () => {
  const { client } = makeClient(() => jsonResponse(200, AUTH_RESPONSE));
  await assert.rejects(() => client.findReservationsByFlight({ flightNumber: "AA1727", date: "not-a-date" }), MoovexError);
});

// ── Normalizers ──────────────────────────────────────────────────────────────

test("normalizeTrip maps flight, times, locations, driver and reservations", () => {
  const n = normalizeTrip(TRIP_FIXTURE.records[0]);
  assert.equal(n.tripId, "900001");
  assert.equal(n.flightNumber, "AA1727");
  assert.equal(n.pickupLocation, "Charlotte Marriott Test South");
  assert.equal(n.dropoffLocation, "Charlotte Douglas Intl Airport");
  assert.equal(n.scheduledPickupTime, unixToIso(1794612960));
  assert.equal(n.timezone, "America/New_York");
  assert.equal(n.driver?.id, "700001");
  assert.equal(n.driver?.isVirtual, false);
  assert.equal(n.reservations.length, 2);
  assert.equal(n.reservations[0].id, "800001");
});

test("normalizeReservation extracts icabbiRequestId from metadata and labels", () => {
  const n = normalizeReservation(RESERVATION_FIXTURE);
  assert.equal(n.metadata.icabbiRequestId, "99001");
  assert.equal(n.tripId, "900001");
  assert.equal(n.pickupLocation, "Charlotte Marriott Test South");
  assert.equal(n.scheduledPickupTime, unixToIso(1794612960));

  const labelOnly = normalizeReservation({ id: 2, labels: [{ key: "ICABBI_REQUEST_ID", value: "77" }], tripId: 3 });
  assert.equal(labelOnly.metadata.icabbiRequestId, "77");
  const none = normalizeReservation({ id: 3 });
  assert.equal(none.metadata.icabbiRequestId, undefined);
});

test("normalizeDriver joins names and picks the first vehicle", () => {
  const n = normalizeDriver(DRIVER_FIXTURE);
  assert.equal(n.displayName, "Test Driver");
  assert.equal(n.vehicle, "TEST123");
  assert.equal(n.status, "offline");
});

test("unixToIso handles unix seconds and rejects junk", () => {
  assert.equal(unixToIso(1794612960), "2026-11-13T23:36:00.000Z");
  assert.equal(unixToIso(undefined), undefined);
  assert.equal(unixToIso(0), undefined);
});

test("unixToLocalIso converts to the reservation's local offset", () => {
  // 1794564600 = 2026-11-13T10:10:00Z. Chicago is CST (UTC-6) after Nov 2, 2026,
  // so the local wall-clock pickup time is 04:10, NOT 10:10.
  assert.equal(unixToLocalIso(1794564600, "America/Chicago"), "2026-11-13T04:10:00-06:00");
  // Summer date exercises the DST path (CDT, UTC-5).
  // 2026-07-15T18:30:00Z = 13:30 in Chicago during CDT.
  const summer = unixToLocalIso(Date.parse("2026-07-15T18:30:00Z") / 1000, "America/Chicago");
  assert.equal(summer, "2026-07-15T13:30:00-05:00");
  assert.equal(unixToLocalIso(undefined, "America/Chicago"), null);
  assert.equal(unixToLocalIso(1794564600, "Not/AZone"), null);
});

test("normalizeReservation carries the Moovex timezone", () => {
  const n = normalizeReservation({ id: 5, date: 1794564600, timezone: "America/Chicago", status: "routed" });
  assert.equal(n.timezone, "America/Chicago");
  assert.equal(n.scheduledPickupTime, "2026-11-13T10:10:00.000Z");
});
