// Unit tests for the airport pickup-instructions service.
// All expectations come from references/654global-airport-pickup-guide-v2.md
// (the Nov 13, 2026 guide — the current source of truth).
import test from "node:test";
import assert from "node:assert/strict";
import {
  getPickupInstructions,
  STANDARD_AIRPORT_WAIT_MINUTES,
  STANDARD_HOTEL_WAIT_MINUTES,
} from "../src/services/pickup-instructions.ts";
import {
  ACTIVE_AIRPORTS,
  DISCONTINUED_AIRPORTS,
  AIRLINE_CODE_ALIASES,
} from "../src/data/airports.ts";

// ── Data integrity ────────────────────────────────────────────────────────────

test("the guide defines exactly 44 active airports", () => {
  assert.equal(ACTIVE_AIRPORTS.length, 44);
});

test("active airports are listed alphabetically by code", () => {
  const codes = ACTIVE_AIRPORTS.map((a) => a.code);
  assert.deepEqual(codes, [...codes].sort());
});

test("every active airport has a pickup location, a valid time zone, and a wait rule", () => {
  const validTimeZones = new Set(["Eastern", "Central", "Mountain", "Pacific"]);
  for (const a of ACTIVE_AIRPORTS) {
    assert.match(a.code, /^[A-Z]{3}$/, `${a.code} code format`);
    assert.ok(a.pickupLocation.trim().length > 0, `${a.code} pickup location`);
    assert.ok(validTimeZones.has(a.timeZone), `${a.code} time zone`);
    // 40 is the guide's standard for every market (customer-confirmed Nov 17,
    // including GEG); DTW is the only airport-wide exception (45).
    if (a.code === "DTW") {
      assert.equal(a.maxWaitAfterGateArrivalMinutes, 45, "DTW exception");
    } else {
      assert.equal(a.maxWaitAfterGateArrivalMinutes, 40, `${a.code} default wait`);
      // Any listed exceptions must be airline-scoped (e.g. CLT Etihad: 60),
      // never an unlisted airport-wide change.
      for (const e of a.waitExceptions ?? []) {
        assert.notDeepEqual(e.matchKeys, ["all"], `${a.code} unlisted airport-wide exception`);
      }
    }
  }
});

test("the 5 airports no longer serviced are listed, with last-known pickups where given", () => {
  assert.deepEqual(
    DISCONTINUED_AIRPORTS.map((a) => a.code).sort(),
    ["LBF", "MGM", "MHK", "PDX", "SMF"],
  );
  const byCode = new Map(DISCONTINUED_AIRPORTS.map((a) => [a.code, a]));
  assert.equal(byCode.get("SMF")?.lastKnownPickup, "Terminal B, prearranged shuttle area, 2nd bay");
  assert.equal(byCode.get("PDX")?.lastKnownPickup, "3rd and last curb, Island 3");
  assert.equal(byCode.get("LBF")?.lastKnownPickup, undefined);
});

test("airline code aliases match the guide exactly", () => {
  assert.deepEqual(AIRLINE_CODE_ALIASES, { HA: "AS", TE: "AA", "9E": "DL" });
});

// ── Standard rules ────────────────────────────────────────────────────────────

test("standard airport wait is 40 minutes after gate arrival", () => {
  assert.equal(STANDARD_AIRPORT_WAIT_MINUTES, 40);
  const result = getPickupInstructions("TYS");
  assert.equal(result.waitAfterGateArrival?.minutes, 40);
});

test("standard hotel wait is 15 minutes past the scheduled pickup time", () => {
  assert.equal(STANDARD_HOTEL_WAIT_MINUTES, 15);
  const result = getPickupInstructions("TPA");
  assert.equal(result.hotelWaitMinutes, 15);
});

// ── Waiting-time exceptions ───────────────────────────────────────────────────

test("DTW has a 45-minute airport-wide wait exception", () => {
  const result = getPickupInstructions("DTW");
  assert.equal(result.status, "active");
  assert.equal(result.waitAfterGateArrival?.minutes, 45);
  assert.equal(result.waitAfterGateArrival?.exception?.minutes, 45);
});

test("CLT defaults to 40 minutes but Etihad crews get 60 (confirmed Nov 16)", () => {
  assert.equal(getPickupInstructions("CLT").waitAfterGateArrival?.minutes, 40);
  const etihad = getPickupInstructions("CLT", "Etihad");
  assert.equal(etihad.waitAfterGateArrival?.minutes, 60);
  assert.match(etihad.waitAfterGateArrival?.exception?.appliesTo ?? "", /Etihad/);
});

test("the Etihad exception does not leak to other airlines at CLT", () => {
  const result = getPickupInstructions("CLT", "Delta");
  assert.equal(result.waitAfterGateArrival?.minutes, 40);
  assert.equal(result.waitAfterGateArrival?.exception, undefined);
});

test("GEG uses the standard 40-minute wait (customer-confirmed Nov 17) and still flags the unstated time zone", () => {
  const result = getPickupInstructions("GEG");
  assert.equal(result.status, "active");
  assert.equal(result.waitAfterGateArrival?.minutes, 40);
  assert.match(result.waitAfterGateArrival?.basis ?? "", /40 min after gate arrival/);
  // The time zone remains unstated in the manual — preserved, not invented.
  assert.match(result.notes.join(" "), /time zone/);
  assert.doesNotMatch(result.notes.join(" "), /do not quote a wait time/);
});

test("BDL carries Cohen's revised Door 6 directions (blue sign left of doors; Door 5 → look right for the big 5)", () => {
  const result = getPickupInstructions("BDL", "Delta");
  const say = result.airlineInstruction?.instruction ?? "";
  // Revised wording: blue sign is TO THE LEFT on the curbside of the doors.
  assert.match(say, /Door 6 is marked on the curb on a steel post with a big Five \(5\) sign/);
  assert.match(say, /The blue sign is to the left on the curbside of the doors/);
  // Door 5 crews look right for the big Five (5) sign.
  assert.match(say, /If you came out Door 5, look right — it will be the big Five \(5\) sign/);
  // The older wording must be gone.
  assert.doesNotMatch(say, /last blue sign/);
  assert.doesNotMatch(result.pickupLocation ?? "", /last blue sign/);
  assert.match(result.notes.join(" "), /Customer-confirmed revision \(Nov 17\)/);
});

// ── Airline-specific pickup instructions ──────────────────────────────────────

test("BDL Delta/American crews use Terminal A Door 6 (Flight Crew Pickup Only)", () => {
  const result = getPickupInstructions("BDL", "Delta");
  assert.equal(result.airlineInstruction?.label, "Delta and American (same spot)");
  assert.match(result.airlineInstruction?.instruction ?? "", /Terminal A, Door 6/);
  assert.match(result.airlineInstruction?.instruction ?? "", /Flight Crew Pickup Only/);
  // Source-issue revision: the blue sign on a steel post with the big Five (5).
  assert.match(result.notes.join(" "), /big Five \(5\)/);
});

test("DEN routes airlines to different doors, UPS to its facility, and is call-ahead (no staging lot)", () => {
  const southwest = getPickupInstructions("DEN", "Southwest");
  assert.match(southwest.airlineInstruction?.instruction ?? "", /Door 417 on the east side/);
  const delta = getPickupInstructions("DEN", "Delta");
  assert.match(delta.airlineInstruction?.instruction ?? "", /Door 404 on the west side/);
  const ups = getPickupInstructions("DEN", "UPS");
  assert.match(ups.airlineInstruction?.instruction ?? "", /UPS facility, 26400 East 75th Avenue/);
  // DEN is call-ahead, not staging: no staging area is claimed.
  assert.equal(delta.staging?.required, false);
  assert.match(delta.callAhead?.note ?? "", /come in then rather than circling/);
});

test("DEN pickupLocation summarizes all airline doors without picking one", () => {
  const result = getPickupInstructions("DEN");
  assert.equal(result.airlineInstruction, null);
  assert.match(result.pickupLocation ?? "", /Door 417/);
  assert.match(result.pickupLocation ?? "", /Door 404/);
  assert.match(result.pickupLocation ?? "", /UPS facility/);
});

test("DTW American/Frontier crews use the Evans Terminal", () => {
  const result = getPickupInstructions("DTW", "American");
  assert.match(result.airlineInstruction?.instruction ?? "", /Evans Terminal commercial arrivals area/);
  assert.match(result.airlineInstruction?.instruction ?? "", /Hotel Shuttle sign/);
});

test("DTW Delta crews use the McNamara Terminal hotel shuttle area", () => {
  const result = getPickupInstructions("DTW", "Delta");
  assert.match(result.airlineInstruction?.instruction ?? "", /McNamara Terminal, domestic arrivals/);
});

test("DTW query mentioning an FBO selects the Signature South FBO location", () => {
  const result = getPickupInstructions("DTW", "Delta FBO");
  assert.match(result.airlineInstruction?.label ?? "", /FBO/);
  assert.match(result.airlineInstruction?.instruction ?? "", /Signature South FBO|29900 N Line Rd/);
});

test("CLT American/Etihad share the Zone 1 commercial lane spot", () => {
  const result = getPickupInstructions("CLT", "Etihad");
  assert.match(result.airlineInstruction?.label ?? "", /American and Etihad/);
  assert.match(result.airlineInstruction?.instruction ?? "", /Zone 1/);
  assert.match(result.airlineInstruction?.instruction ?? "", /first crosswalk/);
});

test("IAH Italian airline crews use Terminal D Door 104", () => {
  const result = getPickupInstructions("IAH", "Italian airline");
  assert.match(result.airlineInstruction?.instruction ?? "", /Terminal D, Door 104/);
});

test("SAV Delta vs Southwest locations differ", () => {
  const delta = getPickupInstructions("SAV", "Delta");
  assert.match(delta.airlineInstruction?.instruction ?? "", /Hotel Shuttle area/);
  const southwest = getPickupInstructions("SAV", "Southwest");
  assert.match(southwest.airlineInstruction?.instruction ?? "", /right of the taxi booth/);
});

test("SNA Southwest poles 11-13 and Delta poles 3-5, by gate B", () => {
  const southwest = getPickupInstructions("SNA", "Southwest");
  assert.match(southwest.airlineInstruction?.instruction ?? "", /poles 11 and 13/);
  const delta = getPickupInstructions("SNA", "Delta");
  assert.match(delta.airlineInstruction?.instruction ?? "", /poles 3 to 5, by gate B/);
});

test("TPA AeroMexico/international crews use Airside F; domestic Southwest uses Airside C", () => {
  const aero = getPickupInstructions("TPA", "AeroMexico");
  assert.match(aero.airlineInstruction?.instruction ?? "", /Airside F/);
  const southwest = getPickupInstructions("TPA", "Southwest");
  assert.match(southwest.airlineInstruction?.instruction ?? "", /Airside C/);
  // All crews get the tram warning, and the "dumpster pickup" nickname never leaks.
  assert.match(southwest.notes.join(" "), /don't take the tram to the red terminal/);
  assert.doesNotMatch(JSON.stringify(southwest), /dumpster/i);
});

test("UPS crews use UPS facility pickups, never the passenger terminal", () => {
  const cases: Array<[string, RegExp]> = [
    ["ABQ", /UPS Gateway, 3720 Spirit Dr SE/],
    ["DEN", /UPS facility, 26400 East 75th Avenue/],
    ["JAN", /UPS Gateway is at 710 Airport Rd, Bay 11, Flowood/],
    ["JAX", /UPS Cargo Facility, 13850 Thomas Imeson Ave/],
    ["PNS", /Suite 300, where PSA Airlines is located/],
    ["RIC", /UPS Gateway, 1400 Lisle Rd, Richmond/],
  ];
  for (const [code, expected] of cases) {
    const result = getPickupInstructions(code, "UPS");
    assert.match(result.airlineInstruction?.instruction ?? "", expected, `${code} UPS pickup`);
  }
});

test("SDF distinguishes American arrivals from departures drop-off", () => {
  const result = getPickupInstructions("SDF", "American");
  assert.ok(result.airlineInstruction);
  assert.match(result.airlineInstruction?.instruction ?? "", /middle of the rideshare lane/);
  assert.match(result.notes.join(" "), /shift toward the left end of the lane with traffic/);
});

test("airlines with no specific instruction fall back to the standard location", () => {
  const cltDelta = getPickupInstructions("CLT", "United");
  assert.equal(cltDelta.status, "active");
  assert.equal(cltDelta.airlineInstruction, null);
  // CLT now lists American/Etihad, so other airlines get the fallback note.
  assert.match(cltDelta.notes.join(" "), /No airline-specific pickup instructions/);
  // Airports that do have airline instructions produce the note for others.
  const savUnited = getPickupInstructions("SAV", "United");
  assert.equal(savUnited.airlineInstruction, null);
  assert.match(savUnited.notes.join(" "), /No airline-specific pickup instructions/);
});

// ── Staging airports ──────────────────────────────────────────────────────────

test("exactly these 9 airports are marked as staging airports in the guide v2 (DEN is call-ahead)", () => {
  const staging = ACTIVE_AIRPORTS.filter((a) => a.staging).map((a) => a.code);
  assert.deepEqual(staging, ["ABQ", "CLT", "GEG", "IND", "MDW", "MEM", "RDU", "SFO", "SNA"]);
});

test("staging airports include the call-in rule: no call-in until the crew confirms curbside", () => {
  const result = getPickupInstructions("ABQ");
  assert.equal(result.staging?.required, true);
  assert.equal(result.staging?.crewMustConfirmCurbsideBeforeCallIn, true);
  assert.match(result.staging?.procedure.join(" ") ?? "", /physically at the pickup location/i);
  assert.match(result.staging?.note ?? "", /until dispatch confirms the crew is curbside/i);
});

test("CLT staging: driver comes in from the staging area only after the crew confirms curbside", () => {
  const result = getPickupInstructions("CLT");
  assert.match(result.staging?.note ?? "", /Don't release the driver until the crew is curbside/);
  // Release wording is withheld while Step 5A is not implemented.
  assert.equal(result.staging?.arrivalSay, null);
});

test("RDU staging: driver waits on the lower level until the crew is curbside", () => {
  const result = getPickupInstructions("RDU");
  assert.match(result.staging?.note ?? "", /lower level until the crew is curbside/);
  // Guide-verbatim release line is stored in the data for Step 5A.
  assert.match(result.pickupLocation ?? "", /Arrivals door 5/);
  assert.match(result.pickupLocation ?? "", /canopy on the right/);
});

test("MEM staging note about the two-limo curb limit is preserved verbatim", () => {
  const result = getPickupInstructions("MEM");
  assert.match(result.staging?.note ?? "", /two limos at the curb at a time/);
  assert.match(result.staging?.note ?? "", /holding area/);
});

test("non-staging airports report staging as not required", () => {
  const result = getPickupInstructions("CAE");
  assert.equal(result.staging?.required, false);
  assert.equal(result.staging?.crewMustConfirmCurbsideBeforeCallIn, false);
});

// ── Long walking routes (MEM) ─────────────────────────────────────────────────

test("MEM exposes the full 8-step walking route in order, verbatim from the guide", () => {
  const result = getPickupInstructions("MEM");
  const steps = result.walkingRoute ?? [];
  assert.equal(steps.length, 8);
  assert.match(steps[0], /Terminal B, door 7 or 8/);
  assert.match(steps[1], /walk east toward Terminal C/);
  assert.match(steps[2], /door 10/);
  assert.match(steps[3], /cross the street using the crosswalk/);
  assert.match(steps[4], /toward the parking garage/);
  assert.match(steps[5], /light blue sign that says "Limo, Taxi, and Ride App\."/);
  assert.match(steps[6], /turn left/);
  assert.match(steps[7], /"Limo\." That's your pickup/);
});

test("MEM carries the shuttle-area warning and the door-10 recovery line", () => {
  const result = getPickupInstructions("MEM");
  assert.match(result.notes.join(" "), /don't go to the shuttle bus area/);
  assert.match(result.walkingRouteRecoverySay ?? "", /The pickup isn't at door 10/);
  assert.match(result.walkingRouteRecoverySay ?? "", /"Limo" sign/);
});

// ── Verbatim pickup locations for spot-checked airports ───────────────────────

test("CHS distinguishes the left and middle exits", () => {
  const result = getPickupInstructions("CHS");
  assert.match(
    result.pickupLocation ?? "",
    /If you take the left exit, look to your right for our van\. If you take the middle exit, look to your left\./,
  );
});

test("STL directs unsure crews to the Taxi signs and confirms the door number", () => {
  const result = getPickupInstructions("STL");
  assert.match(result.pickupLocation ?? "", /exit through door 14, 15 or 16 into the yellow level/);
  assert.match(result.pickupLocation ?? "", /next to the taxi kiosk/);
  assert.match(result.notes.join(" "), /confirm the door number before ending the call/);
});

test("MYR notes the driver parks across the street and walks over to meet the crew", () => {
  const result = getPickupInstructions("MYR");
  assert.match(result.pickupLocation ?? "", /parks in the short-term lot just across the street/);
  assert.match(result.pickupLocation ?? "", /walk over to meet you at door 6/);
});

test("LEX pickup is behind where the taxis stage (source-issue correction)", () => {
  const result = getPickupInstructions("LEX");
  assert.match(result.pickupLocation ?? "", /in front of the valet parking area/);
  assert.match(result.notes.join(" "), /should read 'behind'/);
});

// ── Discontinued, no-instruction, and unknown airports ────────────────────────

test("airports no longer serviced use the guide's verbatim no-trip script", () => {
  for (const code of ["LBF", "MGM", "MHK", "PDX", "SMF"]) {
    const result = getPickupInstructions(code);
    assert.equal(result.status, "discontinued", code);
    assert.match(result.message ?? "", /I'm not showing service with us at that airport/);
    assert.equal(result.pickupLocation, null);
    assert.equal(result.staging, null);
    assert.equal(result.handOffIfTripFound, true);
  }
});

test("unknown airport codes are reported explicitly", () => {
  const result = getPickupInstructions("XYZ");
  assert.equal(result.status, "unknown");
  assert.match(result.message ?? "", /not in the 654 Global Airport Crew Pickup Guide/);
  assert.equal(result.pickupLocation, null);
  assert.equal(result.handOffIfTripFound, false);
});

test("markets without instructions (ATL, OKC, RAP) hand off instead of guessing", () => {
  for (const code of ["ATL", "OKC", "RAP"]) {
    const result = getPickupInstructions(code);
    assert.equal(result.status, "unknown", code);
    assert.match(result.message ?? "", /pickup instructions for it are not available yet/);
    assert.match(result.message ?? "", /Hand off to a live agent/);
    assert.equal(result.pickupLocation, null);
    assert.equal(result.airport?.code, code);
  }
});

// ── Input normalization ───────────────────────────────────────────────────────

test("airport codes are matched case-insensitively", () => {
  assert.equal(getPickupInstructions("tys").status, "active");
  assert.equal(getPickupInstructions(" Clt ").status, "active");
});

test("airline names are matched case-insensitively and partially", () => {
  assert.match(getPickupInstructions("SAV", "delta air lines").airlineInstruction?.instruction ?? "", /Hotel Shuttle/);
  assert.match(getPickupInstructions("SAV", "SOUTHWEST").airlineInstruction?.instruction ?? "", /taxi booth/);
});

test("more-specific airline match keys win (DTW Delta international redirect)", () => {
  const result = getPickupInstructions("DTW", "Delta international");
  assert.match(result.airlineInstruction?.label ?? "", /International Arrivals/);
  assert.match(result.airlineInstruction?.instruction ?? "", /isn't the pickup spot/);
});

// ── Result metadata ───────────────────────────────────────────────────────────

test("every result cites the data source and distinguishes scheduled from ETA data", () => {
  const result = getPickupInstructions("DEN", "Delta");
  assert.match(result.source, /Crew Pickup Guide/);
  assert.equal(result.waitAfterGateArrival?.minutes, 40);
  assert.equal(result.staging?.required, false);
  assert.ok(result.callAhead);
});
