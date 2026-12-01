// Unit tests for the confirm_curbside tool (Step 5A TEST MODE safety check).
// All Make.com, Moovex, iCabbi, and tracking interactions are stubbed.
// No test ever calls the real Make.com webhook, invents a key, or triggers
// any notification. CURBSIDE_RELEASE_LIVE stays false in production data;
// tests inject the flag or TEST MODE via the runtime only.
//
// Make.com TEST contract (dedicated scenario 7061473):
//   success body: {"status":"ok","test":true}  → accepted_test, simulated only
// Make.com production contract (Curb Side Flow 5693243):
//   success body: {"status":"ok"}              → accepted, live flag only
// Anything else on a 2xx → contract_mismatch. Never a success claim.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { executeConfirmCurbside } from "../src/tools/confirm-curbside.ts";
import { MakeCurbsideClient } from "../src/integrations/make-curbside.ts";
import type { ToolRuntime } from "../src/tools/types.ts";
import type { MoovexClient, NormalizedReservation, NormalizedTrip } from "../src/integrations/moovex.ts";
import type { IcabbiClient } from "../src/integrations/icabbi.ts";
import type { IcabbiTrackingClient, TrackingPollResult } from "../src/integrations/icabbi-tracking.ts";

const TEST_CONTRACT_BODY = '{"status":"ok","test":true}';
const PRODUCTION_CONTRACT_BODY = '{"status":"ok"}';

function reservation(overrides: Partial<NormalizedReservation> = {}): NormalizedReservation {
  return {
    id: "800001",
    tripId: "900001",
    status: "routed",
    pickupLocation: "Test Hotel Memphis",
    scheduledPickupTime: "2026-11-17T22:30:00.000Z",
    plannedPickupTime: "2026-11-17T22:30:00.000Z",
    flightNumber: "WN1234",
    airline: "Southwest Airlines",
    metadata: {},
    ...overrides,
  };
}

function trip(overrides: Partial<NormalizedTrip> = {}): NormalizedTrip {
  return {
    tripId: "900001",
    flightNumber: "WN1234",
    pickupLocation: "Test Hotel Memphis",
    reservations: [{ id: "800001", status: "routed", metadata: {} }],
    metadata: { icabbiRequestIds: [] },
    driver: { id: "42", displayName: "Driver One", isVirtual: false },
    ...overrides,
  };
}

interface Stubs {
  makeCalls?: Array<Record<string, unknown>>;
  makeResponse?: { ok: boolean; httpStatus: number | null; body: string | null; error?: string };
  reservation?: NormalizedReservation | null;
  trip?: NormalizedTrip | null;
  bookingExtras?: string[] | null;
  bookingError?: boolean;
  tracking?: TrackingPollResult | null;
  moovexAuthError?: boolean;
  makeThrow?: boolean;
  testMode?: boolean;
}

function makeRuntime(opts: Stubs = {}): ToolRuntime {
  const moovex = {
    getReservationNormalized: async (id: string | number) =>
      opts.reservation === undefined ? reservation({ id: String(id) }) : opts.reservation,
    getTripNormalized: async (id: string | number) =>
      opts.trip === undefined ? trip({ tripId: String(id) }) : opts.trip,
    authenticate: async () => {
      if (opts.moovexAuthError) throw new Error("auth down");
      return "moovex-test-token";
    },
  } as unknown as MoovexClient;
  const icabbi = {
    getBookingById: async () => {
      if (opts.bookingError) throw new Error("icabbi down");
      return opts.bookingExtras === undefined
        ? null
        : { requestId: "10463469", extrasIds: opts.bookingExtras, availableFields: [] };
    },
  } as unknown as IcabbiClient;
  const tracking = {
    poll: async () => opts.tracking ?? null,
  } as unknown as IcabbiTrackingClient;
  const makeCalls: Array<Record<string, unknown>> = opts.makeCalls ?? [];
  const makeCurbside = {
    trigger: async (req: Record<string, unknown>) => {
      makeCalls.push(req);
      if (opts.makeThrow) throw new Error("network down");
      return opts.makeResponse ?? makeResponse(true, 200, PRODUCTION_CONTRACT_BODY);
    },
  } as unknown as MakeCurbsideClient;
  return {
    moovex,
    icabbi,
    icabbiTracking: tracking,
    tripStatus: {} as ToolRuntime["tripStatus"],
    makeCurbside,
    makeCurbsideKey: "test-key",
    // Tests run with the live flag ON by default for the production-path cases;
    // the production data flag stays false (asserted in guide-v2 rules tests).
    curbsideReleaseLive: true,
    makeCurbsideTestMode: opts.testMode ?? false,
    ...({ makeCalls } as object),
  } as ToolRuntime & { makeCalls: Array<Record<string, unknown>> };
}

function calls(rt: ToolRuntime): Array<Record<string, unknown>> {
  return (rt as ToolRuntime & { makeCalls: Array<Record<string, unknown>> }).makeCalls;
}

function makeResponse(ok: boolean, httpStatus: number | null, body: string | null = null) {
  return ok
    ? { ok: true, httpStatus, body }
    : { ok: false, httpStatus, body, error: `Make.com webhook responded with HTTP ${httpStatus}` };
}

// ── Flag and config gates (zero upstream calls) ──────────────────────────────

test("with the production flag (false) and no TEST MODE, the tool returns release_disabled and never calls Make", async () => {
  const runtime = {
    ...makeRuntime({ makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) }),
    curbsideReleaseLive: undefined,
    makeCurbsideTestMode: false,
  } as ToolRuntime;
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "release_disabled");
  assert.equal(body.makeHttpStatus, null);
  assert.equal(body.arrivalSay, null);
  assert.equal(body.driverNotified, false);
  assert.equal(calls(runtime).length, 0);
});

test("without Make configuration, the tool returns config_error and never calls out", async () => {
  const runtime = makeRuntime({ testMode: true });
  runtime.makeCurbside = undefined;
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "config_error");
  assert.equal(calls(runtime).length, 0);
});

test("missing reservationId and tripId is rejected with invalid_params", async () => {
  const runtime = makeRuntime();
  const res = await executeConfirmCurbside({}, runtime);
  assert.equal(res.httpStatus, 400);
});

test("non-numeric ids are rejected with invalid_params", async () => {
  const runtime = makeRuntime();
  const res = await executeConfirmCurbside({ reservationId: "abc" }, runtime);
  assert.equal(res.httpStatus, 400);
});

// ── Business gates ────────────────────────────────────────────────────────────

test("an unknown reservation is reported as not_found", async () => {
  const runtime = makeRuntime({ reservation: null, trip: null });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "not_found");
  assert.equal(body.driverNotified, false);
  assert.equal(calls(runtime).length, 0);
});

test("a canceled trip is blocked before any webhook call (canceled can be a data error)", async () => {
  const runtime = makeRuntime({ reservation: reservation({ status: "canceled" }) });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "blocked_status");
  assert.equal(body.statusCategory, "canceled");
  assert.equal(calls(runtime).length, 0);
});

test("live tracking wins: an ENROUTE dispatch state does not block the release", async () => {
  const runtime = makeRuntime({
    reservation: reservation({
      status: "routed",
      metadata: { icabbiTrackingUrl: "https://token.track.taxi/i/token" },
    }),
    tracking: { ok: true, status: "ok", retrievedAt: "", dispatchStatus: "ENROUTE", state: "enroute", etaMinutes: 7, driverPosition: null, vehicle: null } as unknown as TrackingPollResult,
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted");
  assert.equal(body.statusCategory, "en_route");
});

test("a trip without a real driver (id 0 / virtual) returns no_driver_assigned and never calls Make", async () => {
  const noDriver = makeRuntime({ trip: trip({ driver: undefined }) });
  const noDriverRes = await executeConfirmCurbside({ reservationId: "800001" }, noDriver);
  assert.equal((noDriverRes.body as Record<string, unknown>).status, "no_driver_assigned");
  assert.equal(calls(noDriver).length, 0);

  const virtual = makeRuntime({ trip: trip({ driver: { id: "0", isVirtual: true } }) });
  const virtualRes = await executeConfirmCurbside({ reservationId: "800001" }, virtual);
  assert.equal((virtualRes.body as Record<string, unknown>).status, "no_driver_assigned");
  assert.equal(calls(virtual).length, 0);
});

test("in live mode, iCabbi extra 'C' already present means already_notified without a second webhook call", async () => {
  const runtime = makeRuntime({
    reservation: reservation({ metadata: { icabbiRequestId: "10463469" } }),
    bookingExtras: ["A", "C"],
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "already_notified");
  assert.equal(body.test, false);
  assert.equal(body.driverNotified, false);
  assert.equal(calls(runtime).length, 0);
  assert.match(body.arrivalSay as string, /3 to 5 minutes/);
});

test("in TEST mode the extras-'C' check is skipped so submissions always exercise the test webhook", async () => {
  const runtime = makeRuntime({
    testMode: true,
    makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY),
    reservation: reservation({ metadata: { icabbiRequestId: "10463469" } }),
    bookingExtras: ["A", "C"],
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted_test");
  assert.equal(calls(runtime).length, 1);
});

test("an iCabbi error never blocks the release (Make side is the authoritative filter)", async () => {
  const runtime = makeRuntime({
    reservation: reservation({ metadata: { icabbiRequestId: "10463469" } }),
    bookingError: true,
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal((res.body as Record<string, unknown>).status, "accepted");
  assert.equal(calls(runtime).length, 1);
});

// ── Make.com call behavior ────────────────────────────────────────────────────

test("an accepted live release sends {tripId, token, key} and returns accepted with the guide line", async () => {
  const runtime = makeRuntime();
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted");
  assert.equal(body.makeHttpStatus, 200);
  assert.equal(body.test, false);
  assert.equal(body.driverNotified, false);
  assert.match(body.arrivalSay as string, /3 to 5 minutes/);
  const sent = calls(runtime)[0];
  assert.deepEqual(
    { tripId: sent.tripId, token: sent.token, key: sent.key },
    { tripId: "900001", token: "moovex-test-token", key: "test-key" },
  );
});

// ── TEST MODE: simulated acceptance ──────────────────────────────────────────

test("TEST MODE: the documented TEST contract yields accepted_test with test:true, driverNotified:false, and NO release wording", async () => {
  const runtime = makeRuntime({
    testMode: true,
    makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 200);
  assert.equal(body.status, "accepted_test");
  assert.equal(body.test, true);
  assert.equal(body.driverNotified, false);
  assert.equal(body.makeHttpStatus, 200);
  // Simulated responses must never surface release wording or an ETA.
  assert.equal(body.arrivalSay, null);
  assert.match(body.message as string, /SIMULATED/);
  assert.match(body.message as string, /No real driver was contacted/);
  const sent = calls(runtime)[0];
  assert.deepEqual(
    { tripId: sent.tripId, token: sent.token, key: sent.key },
    { tripId: "900001", token: "moovex-test-token", key: "test-key" },
  );
});

test("TEST safety: even with the live flag on, a test:true response stays accepted_test with arrivalSay null", async () => {
  const runtime = makeRuntime({
    testMode: true,
    makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted_test");
  assert.equal(body.arrivalSay, null);
});

// ── TEST MODE: contract validation ───────────────────────────────────────────

test("TEST MODE: a production-contract body while the release is not live is a contract_mismatch, never a success", async () => {
  const runtime = {
    ...makeRuntime({
      testMode: true,
      makeResponse: makeResponse(true, 200, PRODUCTION_CONTRACT_BODY),
    }),
    // The TEST-mode scenario: the live flag is still false (operator has only
    // flipped TEST MODE). A production-shaped body then matches nothing.
    curbsideReleaseLive: false,
  } as ToolRuntime;
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "contract_mismatch");
  assert.equal(body.test, false);
  assert.equal(body.driverNotified, false);
  assert.equal(body.arrivalSay, null);
});

test("a non-ok status is a contract_mismatch even with test:true", async () => {
  const runtime = makeRuntime({
    makeResponse: makeResponse(true, 200, '{"status":"error","test":true}'),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  assert.equal((res.body as Record<string, unknown>).status, "contract_mismatch");
});

test("a non-JSON body is a contract_mismatch", async () => {
  const runtime = makeRuntime({
    makeResponse: makeResponse(true, 200, "OK"),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  assert.equal((res.body as Record<string, unknown>).status, "contract_mismatch");
});

test("an empty body is a contract_mismatch", async () => {
  const runtime = makeRuntime({
    makeResponse: makeResponse(true, 200, null),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  assert.equal((res.body as Record<string, unknown>).status, "contract_mismatch");
});

test("a JSON body without status is a contract_mismatch", async () => {
  const runtime = makeRuntime({
    makeResponse: makeResponse(true, 200, '{"test":true}'),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  assert.equal((res.body as Record<string, unknown>).status, "contract_mismatch");
});

test("an error status never includes release wording", async () => {
  const runtime = makeRuntime({ makeResponse: makeResponse(false, 500) });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "make_error");
  assert.equal(body.makeHttpStatus, 500);
  assert.equal(body.arrivalSay, null);
  assert.equal(body.driverNotified, false);
  assert.match(body.error as string, /HTTP 500/);
});

test("a Make network failure is reported as upstream_error", async () => {
  const runtime = makeRuntime({ makeThrow: true });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "upstream_error");
  assert.equal(body.arrivalSay, null);
  assert.equal(body.driverNotified, false);
});

test("a Moovex auth failure before the Make call is reported as upstream_error", async () => {
  const runtime = makeRuntime({ moovexAuthError: true });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  assert.equal(res.httpStatus, 502);
  assert.equal((res.body as Record<string, unknown>).status, "upstream_error");
  assert.equal(calls(runtime).length, 0);
});

// ── Trip resolution by tripId ─────────────────────────────────────────────────

test("tripId alone resolves the first reservation and triggers the release", async () => {
  const runtime = makeRuntime({
    trip: trip({ reservations: [{ id: "800001", status: "routed", metadata: {} }] }),
  });
  const res = await executeConfirmCurbside({ tripId: "900001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted");
  assert.equal(body.reservationId, "800001");
});

// ── Airport-aware arrival line (live path only) ─────────────────────────────

test("an accepted release at RDU surfaces the RDU staging line, not the generic one", async () => {
  const runtime = makeRuntime({
    trip: trip({ pickupLocation: "Raleigh-Durham International Airport (RDU), Arrivals door 5" }),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted");
  assert.equal(body.airportCode, "RDU");
  assert.equal(
    body.arrivalSay,
    "Your driver is pulling down from the waiting area and should be there in about 3 to 5 minutes.",
  );
  assert.equal(body.stagingArea, "Waiting area (the driver waits on the lower level)");
});

test("an accepted release at MEM surfaces the two-limo holding-area line", async () => {
  const runtime = makeRuntime({
    trip: trip({ pickupLocation: "Memphis International Airport (MEM), Limo sign past Terminal C Door 10" }),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.airportCode, "MEM");
  assert.match(body.arrivalSay as string, /two limos at the curb at a time/);
  assert.match(body.arrivalSay as string, /3 to 5 minutes/);
});

// ── Premature notification: the crew must confirm curbside BEFORE any call ──

test("premature notification guard: the instructions gate confirm_curbside behind explicit crew confirmation", () => {
  const cfg = JSON.parse(readFileSync("src/native-assistant/assistant.config.json", "utf8"));
  const instructions = cfg.instructions as string;
  // The agent must ask whether the crew is physically at the pickup spot...
  assert.match(instructions, /Are you outside at the pickup spot right now\?/);
  // ...and must NOT call confirm_curbside if they are not there yet.
  assert.match(instructions, /do NOT call confirm_curbside/);
  // ...and must confirm the correct pickup location from the lookup first.
  assert.match(instructions, /call confirm_curbside with the reservationId \(or tripId\) from the lookup earlier in this conversation/);
});

test("premature notification guard: an accepted_test response offers no release wording the agent could say aloud", async () => {
  const runtime = makeRuntime({
    testMode: true,
    makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY),
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted_test");
  // The only speakable line (arrivalSay) is null, and the message explicitly
  // forbids telling the crew the driver is on the way.
  assert.equal(body.arrivalSay, null);
  assert.match(body.message as string, /Do not tell the crew their driver is on the way/);
  // No ETA, no "3 to 5 minutes" anywhere in the payload.
  assert.doesNotMatch(JSON.stringify(body), /3 to 5 minutes/);
});

// ── Duplicate submissions ────────────────────────────────────────────────────

test("duplicate submissions in live mode: a second release is refused before any webhook call", async () => {
  const runtime = makeRuntime({
    reservation: reservation({ metadata: { icabbiRequestId: "10463469" } }),
    bookingExtras: ["A", "C"],
  });
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "already_notified");
  assert.equal(body.test, false);
  assert.equal(body.driverNotified, false);
  assert.equal(calls(runtime).length, 0, "no second webhook call for an already-released trip");
});

test("duplicate submissions in TEST mode: repeats stay simulated — driverNotified stays false and no release wording appears", async () => {
  const runtime = makeRuntime({
    testMode: true,
    makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY),
  });
  for (let i = 0; i < 2; i++) {
    const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.status, "accepted_test", `submission ${i + 1}`);
    assert.equal(body.test, true);
    assert.equal(body.driverNotified, false);
    assert.equal(body.arrivalSay, null);
  }
  // Both submissions go to the dedicated TEST webhook (simulated-only); the
  // real-release dedupe (iCabbi extra "C") applies only in live mode.
  assert.equal(calls(runtime).length, 2);
});

// ── Numeric-id argument handling (first phone test: the agent passed a ───────
//    flight number / JSON numbers and got 400 invalid_params) ──────────────────

test("a numeric reservationId supplied as a JSON number is accepted and normalized", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: 1169744 }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 200);
  assert.equal(body.status, "accepted_test");
  assert.equal(body.test, true);
  assert.equal(body.driverNotified, false);
  // The Make payload carries the numeric id as a string.
  assert.equal(String(calls(runtime)[0]?.tripId), "900001");
});

test("a numeric tripId supplied as a JSON number is accepted and normalized", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ tripId: 900001 }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 200);
  assert.equal(body.status, "accepted_test");
  assert.equal(String(calls(runtime)[0]?.tripId), "900001");
});

test("numeric id strings are still accepted with surrounding whitespace trimmed", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: " 1169744 " }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "accepted_test");
});

test("a flight number passed as reservationId is rejected, never treated as an id", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: "AA0525" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 400);
  assert.equal(body.error && (body.error as Record<string, unknown>).code, "invalid_params");
  assert.match((body.error as Record<string, unknown>).message as string, /not the flight number/);
  assert.equal(calls(runtime).length, 0, "no Make call for a flight-number id");
});

test("non-integer and negative numeric ids are rejected", async () => {
  for (const bad of [1169744.5, -1, 0]) {
    const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
    const res = await executeConfirmCurbside({ reservationId: bad as unknown as string }, runtime);
    assert.equal(res.httpStatus, 400, `reservationId ${bad}`);
    assert.equal(calls(runtime).length, 0, `no Make call for reservationId ${bad}`);
  }
});

// ── Null-filled webhook parameters (second phone test root cause) ────────────
// Telnyx webhook tools null-fill every declared body parameter, so the
// assistant's single-ID calls arrive as e.g.
// {"reservationId":"1169744","tripId":null}. Null/empty siblings must be
// treated as absent, never as invalid values.

test("a null tripId next to a valid reservationId is treated as absent", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: "1169744", tripId: null }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 200);
  assert.equal(body.status, "accepted_test");
  assert.equal(body.test, true);
  assert.equal(body.driverNotified, false);
  // Make payload carries the resolved trip id (string).
  assert.equal(String(calls(runtime)[0]?.tripId), "900001");
});

test("a null reservationId next to a valid tripId is treated as absent", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: null, tripId: "1180297" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 200);
  assert.equal(body.status, "accepted_test");
  assert.equal(String(calls(runtime)[0]?.tripId), "900001");
});

test("both valid ids together are accepted", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: "800001", tripId: "900001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 200);
  assert.equal(body.status, "accepted_test");
});

test("both ids null are rejected as missing", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: null, tripId: null }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 400);
  assert.equal((body.error as Record<string, unknown>).code, "invalid_params");
  assert.match((body.error as Record<string, unknown>).message as string, /required/);
  assert.equal(calls(runtime).length, 0, "no Make call for an all-null body");
});

test("both ids empty strings are rejected as missing", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: "", tripId: "" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 400);
  assert.match((body.error as Record<string, unknown>).message as string, /required/);
  assert.equal(calls(runtime).length, 0);
});

test("a whitespace-only id counts as empty and is rejected", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: "   " }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 400);
  assert.match((body.error as Record<string, unknown>).message as string, /required/);
  assert.equal(calls(runtime).length, 0);
});

test("an invalid non-empty id is still rejected next to a null sibling", async () => {
  const runtime = makeRuntime({ testMode: true, makeResponse: makeResponse(true, 200, TEST_CONTRACT_BODY) });
  const res = await executeConfirmCurbside({ reservationId: "AA0525", tripId: null }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(res.httpStatus, 400);
  assert.match((body.error as Record<string, unknown>).message as string, /not the flight number/);
  assert.equal(calls(runtime).length, 0, "no Make call for a flight-number id");
});
