// Unit tests for the get_pickup_instructions tool (Step 4A).
// Expectations come from references/654global-airport-pickup-guide-v2.md
// (the Nov 13, 2026 guide — the current source of truth).
import test from "node:test";
import assert from "node:assert/strict";
import { executeGetPickupInstructions } from "../src/tools/get-pickup-instructions.ts";
import type { ToolRuntime } from "../src/tools/types.ts";

const RUNTIME = {} as ToolRuntime; // this tool never touches upstream APIs

test("standard airport returns the verbatim pickup location", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "CAE" }, RUNTIME);
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "active");
  assert.equal(body.airportCode, "CAE");
  assert.equal(body.airportName, "Columbia Metropolitan Airport");
  assert.match(body.pickupInstructions as string, /prearranged parking lot/);
  assert.equal(body.stagingRequired, false);
  assert.equal(body.waitingTimeMinutes, 40);
  assert.equal(body.timeZone, "Eastern");
  assert.equal(body.requiresHumanAssistance, false);
});

test("airline-specific instructions are included in the composed instruction", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "SAV", airline: "Delta" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.match(body.pickupInstructions as string, /Delta: Walk out under the sign for the Hotel Shuttle area/);
  // The verbatim standard location is still available for reference.
  assert.match(body.pickupLocation as string, /Delta: walk out under the sign for the Hotel Shuttle area/);
});

test("staging airports expose the crew-curbside confirmation rule, with release wording withheld", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "ABQ" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.stagingRequired, true);
  assert.equal(body.crewMustConfirmCurbsideBeforeCallIn, true);
  assert.equal(body.stagingArea, "Off-site (outside the airport)");
  // While Step 5A is not implemented, no release wording is surfaced and the
  // agent can never imply a driver was released or notified.
  assert.equal(body.stagingArrivalSay, null);
  assert.equal(body.callAheadNote, null);
});

test("MEM returns the 8-step walking route one step at a time data", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "MEM" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  const steps = body.walkingRouteSteps as string[];
  assert.equal(steps.length, 8);
  assert.match(steps[0], /Terminal B, door 7 or 8/);
  assert.match(steps[7], /"Limo\." That's your pickup/);
  const notes = body.specialNotes as string[];
  assert.ok(notes.some((n) => /don't go to the shuttle bus area/.test(n)));
});

test("DEN surfaces the call-ahead model instead of a staging area", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "DEN" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.stagingRequired, false);
  assert.match(body.callAheadNote as string, /come in then rather than circling/);
});

test("waiting-time exceptions are surfaced (DTW 45, CLT Etihad 60)", async () => {
  const dtw = await executeGetPickupInstructions({ airportCode: "DTW" }, RUNTIME);
  assert.equal((dtw.body as Record<string, unknown>).waitingTimeMinutes, 45);
  const etihad = await executeGetPickupInstructions({ airportCode: "CLT", airline: "Etihad" }, RUNTIME);
  assert.equal((etihad.body as Record<string, unknown>).waitingTimeMinutes, 60);
  const clt = await executeGetPickupInstructions({ airportCode: "CLT" }, RUNTIME);
  assert.equal((clt.body as Record<string, unknown>).waitingTimeMinutes, 40);
});

test("GEG surfaces the standard 40-minute wait (customer-confirmed Nov 17) and flags the unstated time zone", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "GEG" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "active");
  assert.equal(body.waitingTimeMinutes, 40);
  assert.equal(body.waitingTimeBasis, "guide standard (40 min after gate arrival)");
  const notes = body.specialNotes as string[];
  // The time zone is still unstated in the manual — preserved, not invented.
  assert.ok(notes.some((n) => /time zone/.test(n)));
  assert.ok(!notes.some((n) => /do not quote a wait time/.test(n)));
});

test("markets without instructions hand off and carry no invented directions", async () => {
  for (const code of ["ATL", "OKC", "RAP"]) {
    const res = await executeGetPickupInstructions({ airportCode: code }, RUNTIME);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.status, "unknown");
    assert.equal(body.requiresHumanAssistance, true);
    assert.equal(body.pickupInstructions, undefined);
    assert.match(body.message as string, /pickup instructions for it are not available yet/);
    assert.match(body.message as string, /Hand off to a live agent/);
  }
});

test("unknown airport codes are reported explicitly", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "ZZZ" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "unknown");
  assert.equal(body.requiresHumanAssistance, true);
  assert.equal(body.pickupInstructions, undefined);
  assert.match(body.message as string, /not in the 654 Global Airport/);
});

test("not-serviced airports return the verbatim no-trip script and the trip-found handoff rule", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "SMF" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "discontinued");
  // No trip found: the script is the answer; a trip found: hand off.
  assert.equal(body.requiresHumanAssistance, false);
  assert.equal(body.handOffIfTripFound, true);
  assert.match(body.message as string, /I'm not showing service with us at that airport/);
  assert.equal(body.airportCode, "SMF");
  assert.equal(body.airportName, "Sacramento");
});

test("airport and airline matching is case-insensitive", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "bdl", airline: "delta" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.airportCode, "BDL");
  assert.match(body.pickupInstructions as string, /Door 6/);
});

test("missing airportCode is rejected with invalid_params", async () => {
  const res = await executeGetPickupInstructions({}, RUNTIME);
  assert.equal(res.httpStatus, 400);
  const body = res.body as Record<string, unknown>;
  assert.equal((body.error as Record<string, unknown>).code, "invalid_params");
});

test("an unlisted airline falls back to the verbatim standard location, never invented specifics", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "SAV", airline: "United" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  // No airline-specific variation was selected (United is not in the guide).
  assert.equal(body.pickupInstructions, body.pickupLocation);
  // The instruction is the guide's verbatim standard location text, which for
  // SAV already lists Delta/Southwest spots — not an invented United rule.
  assert.match(body.pickupInstructions as string, /^Delta: walk out under the sign/);
});

test("passenger-type notes are included as special notes", async () => {
  const res = await executeGetPickupInstructions({ airportCode: "VPS" }, RUNTIME);
  const body = res.body as Record<string, unknown>;
  const notes = body.specialNotes as string[];
  assert.ok(notes.some((n) => n.startsWith("Retail limo guests:")));
});
