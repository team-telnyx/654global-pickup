// Focused regressions for Cohen's RDU test case and the airport-name
// resolution behavior behind it.
//
// Cohen's test case: "I'm at the curb in Raleigh. Where's my driver?"
//   Expected: confirm Arrivals Door 5, under the canopy on the right, then
//   the curbside handoff — which stays honest while Step 5A is disabled.
//
// Behaviors under test:
//   1. General airport questions need no flight number: a spoken city name
//      ("Raleigh") must resolve to RDU and return the guide-verbatim
//      directions directly.
//   2. Driver lookups still require a caller-given flight number (assistant
//      instruction), and confirm_curbside cannot run without a trip lookup.
//   3. No release claims from airport instructions alone: staging arrivalSay
//      stays null while CURBSIDE_RELEASE_LIVE is false, and confirm_curbside
//      returns release_disabled with zero Make calls.
//   4. "Raleigh" resolves to RDU (Raleigh-Durham International Airport).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getPickupInstructions } from "../src/services/pickup-instructions.ts";
import { executeGetPickupInstructions } from "../src/tools/get-pickup-instructions.ts";
import { executeConfirmCurbside } from "../src/tools/confirm-curbside.ts";
import type { ToolRuntime } from "../src/tools/types.ts";
import { CURBSIDE_RELEASE_LIVE } from "../src/data/airports.ts";

const RUNTIME = {} as ToolRuntime;

// ── 4 + 1: "Raleigh" resolves to RDU; general directions need no flight number ──

test("\"Raleigh\" resolves to RDU (Raleigh-Durham International Airport)", () => {
  const r = getPickupInstructions("Raleigh");
  assert.equal(r.status, "active");
  assert.equal(r.airport?.code, "RDU");
  assert.equal(r.airport?.name, "Raleigh-Durham International Airport");
});

test("spelled variants resolve: \"Raleigh-Durham\", \"raleigh durham\", and the RDU code itself", () => {
  for (const q of ["Raleigh-Durham", "raleigh durham", "RDU", "rdu"]) {
    const r = getPickupInstructions(q);
    assert.equal(r.status, "active", q);
    assert.equal(r.airport?.code, "RDU", q);
  }
});

test("RDU directions answer directly with no flight number: Arrivals door 5, under the canopy on the right", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "Raleigh" }, RUNTIME);
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "active");
  assert.equal(body.airportCode, "RDU");
  assert.match(body.pickupInstructions as string, /Arrivals door 5/i);
  assert.match(body.pickupInstructions as string, /under the canopy on the right/i);
  // The response is pure guide data — nothing about drivers, dispatch, or releases.
  const text = JSON.stringify(body);
  assert.doesNotMatch(text, /3 to 5 minutes/);
  assert.doesNotMatch(text, /driver is on the way|driver has been notified|driver was released/i);
});

test("RDU staging is reported as required with the staging note, but no arrival line while the release is disabled", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "RDU" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.stagingRequired, true);
  assert.match(body.stagingArea as string, /Waiting area/);
  assert.equal(body.stagingArrivalSay, null);
});

test("name resolution is derived from guide data, not invented cities", () => {
  // Cities that appear in the guide's own airport names resolve — including
  // "Hobby", which is part of HOU's guide name ("William P. Hobby Airport").
  for (const [city, code] of [
    ["Memphis", "MEM"],
    ["Charlotte", "CLT"],
    ["Spokane", "GEG"],
    ["Tampa", "TPA"],
    ["Hobby", "HOU"],
  ] as const) {
    assert.equal(getPickupInstructions(city).airport?.code, code, city);
  }
  // Cities that never appear in the airport's name stay unresolved — never guessed.
  for (const city of ["Knoxville", "Nowhereville"]) {
    assert.equal(getPickupInstructions(city).status, "unknown", city);
  }
});

test("ambiguous names match nothing instead of guessing", () => {
  // "san" alone is a token of both San Francisco and San José — must not resolve.
  assert.equal(getPickupInstructions("San").status, "unknown");
  assert.equal(getPickupInstructions("XQZQ").status, "unknown");
});

test("exact airport codes still take precedence and other statuses are unchanged", () => {
  assert.equal(getPickupInstructions("PDX").status, "discontinued");
  assert.equal(getPickupInstructions("Portland").status, "discontinued"); // by name
  assert.equal(getPickupInstructions("ATL").status, "unknown");
  assert.equal(getPickupInstructions("RDU").airlineInstruction, null); // no airline split at RDU
});

// ── 2: driver lookups require the flight number; confirm_curbside needs the trip ──

test("assistant instructions require a caller-given flight number before any trip lookup", () => {
  const cfg = JSON.parse(readFileSync("src/native-assistant/assistant.config.json", "utf8"));
  const instructions = cfg.instructions as string;
  assert.match(instructions, /NEVER call find_crew_trip unless the CALLER has said a flight number/);
  assert.match(instructions, /just the flight number/);
  // General airport questions stay flight-number-free.
  assert.match(instructions, /need NO flight number/);
});

// ── 3: no release claims from instructions alone; Step 5A stays off ──

test("CURBSIDE_RELEASE_LIVE is still false", () => {
  assert.equal(CURBSIDE_RELEASE_LIVE, false);
});

test("confirm_curbside stays release_disabled with zero Make calls (handoff only)", async () => {
  const calls: unknown[] = [];
  const runtime = {
    moovex: {
      getReservationNormalized: async () => null,
      getTripNormalized: async () => null,
    },
    icabbi: {},
    icabbiTracking: { poll: async () => null },
    curbsideReleaseLive: false,
    makeCurbsideTestMode: false,
    makeCalls: calls,
  } as unknown as ToolRuntime & { makeCalls: unknown[] };
  const res = await executeConfirmCurbside({ reservationId: "800001" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "release_disabled");
  assert.equal(body.driverNotified, false);
  assert.equal(body.arrivalSay, null);
  assert.equal(calls.length, 0);
  assert.match(body.message as string, /crew office/);
});

test("the staging-arrival wording exists only behind the live flag in the data, and is withheld by the service", () => {
  // Data stores the guide line (used only when CURBSIDE_RELEASE_LIVE is true)...
  const byCode = getPickupInstructions("RDU");
  assert.equal(byCode.staging?.crewMustConfirmCurbsideBeforeCallIn, true);
  // ...but the served value is null while the flag is off, so no 3–5-minute
  // claim can ever come from the airport instructions alone.
  assert.equal(byCode.staging?.arrivalSay, null);
});
