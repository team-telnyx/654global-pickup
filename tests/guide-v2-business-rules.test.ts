// Guide v2 business rules, safeguards, and pending-milestone tracking.
//
// Source of truth: references/654global-airport-pickup-guide-v2.md
// (Nov 13, 2026; interim Arrived wording approved Nov 16).
//
// Tests that depend on integrations NOT yet implemented are recorded here as
// explicitly skipped, never as passing:
//   • Step 5A Make-side duplicate-SMS dedupe (customer's Make change decision).
// Step 5A (tool-side curbside flow) and Step 5B (live-agent transfer config)
// are implemented — see tests/tools-confirm-curbside.test.ts and the
// Step 5B block below. The transfer action itself runs on Telnyx's platform;
// the mockable surface (tool wiring + instruction rules) is tested here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { categorizeTripStatus } from "../src/services/trip-status.ts";
import { executeGetPickupInstructions } from "../src/tools/get-pickup-instructions.ts";
import {
  CURBSIDE_RELEASE_LIVE,
  NOT_SERVICED_SAY,
  GENERIC_STAGING_ARRIVAL_SAY,
  ACTIVE_AIRPORTS,
  STAGING_PROCEDURE_STEPS,
} from "../src/data/airports.ts";
import { TOOL_NAMES } from "../src/tools/types.ts";
import type { ToolRuntime } from "../src/tools/types.ts";

const RUNTIME = {} as ToolRuntime;

// ── Status translation table (guide §8) ──────────────────────────────────────

test("raw statuses are never surfaced as speech: every raw status maps to a speakable category", () => {
  assert.equal(categorizeTripStatus("routed"), "on_file");
  assert.equal(categorizeTripStatus("new"), "on_file");
  assert.equal(categorizeTripStatus("canceled"), "canceled");
  assert.equal(categorizeTripStatus("dropped"), "completed");
  assert.equal(categorizeTripStatus("follow-on"), "follow_on");
  assert.equal(categorizeTripStatus(null), "unknown");
});

test("live tracking states translate before reservation statuses", () => {
  assert.equal(categorizeTripStatus("routed", { ok: true, state: "enroute" }), "en_route");
  assert.equal(categorizeTripStatus("routed", { ok: true, state: "arrived" }), "arrived");
  assert.equal(categorizeTripStatus("routed", { ok: true, state: "passenger_contacted" }), "arrived");
  assert.equal(categorizeTripStatus("routed", { ok: false, state: "enroute" }), "on_file");
});

// ── Curbside safeguards (Step 5A is NOT implemented) ─────────────────────────

test("curbside release is not live: staging arrival lines are withheld from tool responses", async () => {
  assert.equal(CURBSIDE_RELEASE_LIVE, false, "flipping this belongs to Step 5A only");
  for (const code of ["ABQ", "CLT", "GEG", "IND", "MDW", "MEM", "RDU", "SFO", "SNA"]) {
    const res = await executeGetPickupInstructions({ airportCode: code }, RUNTIME);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.stagingRequired, true, code);
    assert.equal(body.stagingArrivalSay, null, `${code} must not surface release wording yet`);
  }
});

test("the guide-verbatim staging release lines exist in the data, ready for Step 5A", () => {
  const byCode = new Map(ACTIVE_AIRPORTS.map((a) => [a.code, a]));
  assert.equal(byCode.get("CLT")?.staging?.arrivalSay, "Your driver is coming in from the staging area and should be there in about 3 to 5 minutes.");
  assert.equal(byCode.get("RDU")?.staging?.arrivalSay, "Your driver is pulling down from the waiting area and should be there in about 3 to 5 minutes.");
  assert.equal(byCode.get("IND")?.staging?.arrivalSay, "Your driver is on the way from the staging area and should be there in approximately 3 to 5 minutes.");
  assert.equal(byCode.get("SNA")?.staging?.arrivalSay, "Your driver is coming from nearby and should be there in about 2 to 5 minutes.");
  assert.match(byCode.get("MEM")?.staging?.arrivalSay ?? "", /two limos at the curb at a time/);
  assert.equal(typeof GENERIC_STAGING_ARRIVAL_SAY, "string");
});

test("staging airports ask the crew to confirm curbside before any release wording applies", () => {
  // Guide §3: ask "Are you outside at the pickup spot right now?" before anything else.
  assert.match(STAGING_PROCEDURE_STEPS.join(" "), /physically at the pickup location/i);
  // No staging airport's data claims a driver was released or notified.
  const serialized = JSON.stringify(ACTIVE_AIRPORTS);
  assert.doesNotMatch(serialized, /I've notified|dispatch has been notified|driver released/i);
});

test("not-serviced airports never turn a crew away when a trip exists (guide: hand off)", () => {
  assert.match(NOT_SERVICED_SAY, /I'm not showing service with us at that airport/);
  // The script is only for the no-trip case; the handoff rule lives in the
  // tool response (handOffIfTripFound) and the assistant instructions.
});

// ── Step 5A — curbside confirmation / Make.com release (implemented, mocked) ──

test("Step 5A: confirm_curbside is registered and its full flow is covered by mocked tests", () => {
  // The complete flow lives in tests/tools-confirm-curbside.test.ts:
  //   1. Crew confirms curbside → Make webhook accepted → guide-verbatim line.
  //   2. No driver assigned → no trigger; offer human dispatch.
  // 3. Canceled/dropped trip → blocked before any webhook call.
  // 4. Repeated curbside request → already_notified via iCabbi extra "C",
  //    no second webhook call.
  // 5. Make 2xx = accepted only; no "driver notified" claims.
  // 6. Flag false (production) → release_disabled with zero upstream calls.
  assert.ok(TOOL_NAMES.includes("confirm_curbside"));
  assert.equal(CURBSIDE_RELEASE_LIVE, false, "stays false until the go-live decision");
});

test("pending Step 5A: cross-channel duplicate-SMS dedupe (Make-side filter)", { skip: "Pending customer decision — extras-'C' check inside the Make scenario" }, () => {
  assert.ok(true);
});

// ── Step 5B — live-agent transfer ─────────────────────────────────────────────
// The transfer itself is executed by the Telnyx platform, so the testable
// surface is the assistant configuration: the transfer tool wiring (target,
// IVR digits, from-number, voicemail handling) and the instruction rules that
// decide when a transfer happens and what the agent says around it.

function transferTool(): { type: string; timeout_ms?: number; transfer: Record<string, unknown> } {
  const tools = JSON.parse(readFileSync("src/native-assistant/assistant.tools.json", "utf8"));
  const found = (tools.tools as Array<Record<string, unknown>>).filter((t) => t.type === "transfer");
  assert.equal(found.length, 1, "exactly one transfer tool must be configured");
  return found[0] as { type: string; timeout_ms?: number; transfer: Record<string, unknown> };
}

test("Step 5B: transfer tool dials the approved dispatch number with auto Option 2", () => {
  const { transfer } = transferTool();
  const targets = transfer.targets as Array<Record<string, string>>;
  assert.equal(targets.length, 1);
  assert.equal(targets[0].to, "+18505742312");
  assert.equal(targets[0].name, "Live Dispatch");
  // Known-good manual-IVR state: no automatic DTMF — the caller hears the IVR
  // menu and presses Option 2 themselves. Auto-DTMF ("ww2" 1 s, "WWWWWWWWWWWW2" 12 s
  // with timeout_ms 20000, "WWWWWWWWW2" 9 s with timeout_ms 20000) all caused
  // failures; delayed DTMF is forbidden pending root-cause analysis.
  assert.equal(targets[0].extension, undefined, "auto-DTMF must stay removed until root cause is understood");
});

test("Step 5B: transfer tool timeout stays at the known-good 5 s default", () => {
  const tool = transferTool();
  // The 20 s override was an unverified experiment; the working configuration
  // ran at 5000. Pin it until delayed DTMF is understood and approved.
  assert.equal(tool.timeout_ms, 5000);
});

test("Step 5B: transfer tool uses the owned test number as from, with no warm-summary audio yet", () => {
  const { transfer } = transferTool();
  // The from-number must be the number the assistant answers on — owned and
  // connected to the TeXML app that already carries an outbound voice profile.
  assert.equal(transfer.from, "+14805367303");
  // Temporary IVR-connectivity test state: no recorded handoff summary is
  // played to the IVR; the caller bridges straight into the menu.
  assert.equal(transfer.warm_transfer_instructions, undefined, "warm summary must stay disabled until DTMF navigation is verified");

  assert.equal((transfer.targets as Array<Record<string, unknown>>)[0].message, undefined, "no per-target message while DTMF navigation is under test");
});

test("Step 5B: voicemail detection stays disabled for the IVR transfer", () => {
  const { transfer } = transferTool();
  // Temporary IVR-connectivity test state: no AMD, so an IVR greeting cannot
  // be misclassified as voicemail and cancel the transfer.
  assert.equal(transfer.voicemail_detection, undefined, "AMD must stay disabled — it misclassified the IVR greeting as voicemail");
});

test("Step 5B: tool description encodes the Guide v2 escalation matrix and its exceptions", () => {
  const { transfer } = transferTool();
  const desc = transfer.description as string;
  // Escalation cases that must trigger a transfer:
  for (const phrase of [
    /asks to speak with a person/i,
    /trip not found for any airline other than Southwest/i,
    /Uber or Lyft/i,
    /not serviced/i,
    /two attempts/i,
    /safety issue, accident, or lost item/i,
    /canceled trip/i,
    /no driver assigned/i,
  ]) {
    assert.match(desc, phrase);
  }
  // Exceptions that must never transfer:
  assert.match(desc, /Never transfer for a Southwest trip that is not found/i);
  assert.match(desc, /time or location change requests/i);
});

test("Step 5B: instructions transfer immediately with the approved phrasing — no more 'cannot transfer' deferral", () => {
  const cfg = JSON.parse(readFileSync("src/native-assistant/assistant.config.json", "utf8"));
  const instructions = cfg.instructions as string;
  // The old honest-deferral paragraph is gone:
  assert.doesNotMatch(instructions, /This line cannot transfer calls/);
  // The hand-off flow is in: the exact filler line, the tool call, and honest failure handling.
  assert.match(instructions, /Of course! Let me connect you with our live dispatch team\. Please stay on the line while I get you through\./);
  assert.match(instructions, /call arm_ivr_option immediately followed by the transfer tool/);
  assert.match(instructions, /never restart the transfer, never call arm_ivr_option or the transfer tool again/);
  assert.doesNotMatch(instructions, /dispatch_handoff/);
  assert.match(instructions, /If the transfer does not complete[^.]*— no answer, voicemail, or an error/);
  assert.match(instructions, /Never claim a transfer succeeded unless the crew was actually connected/);
  // Scripted exceptions survive:
  assert.match(instructions, /Two situations are never transferred/);
  assert.match(
    instructions,
    /we can't dispatch it without paperwork/, // Southwest missing-trip script
  );
  assert.match(
    instructions,
    /we can't make changes without an email from your crew scheduler/, // change-request script
  );
});

test("Step 5B: every Guide v2 hand-off rule still points at dispatch (no orphaned rules)", () => {
  const cfg = JSON.parse(readFileSync("src/native-assistant/assistant.config.json", "utf8"));
  const instructions = cfg.instructions as string;
  // The hand-off section keeps its trigger list; the hand-off outcome now routes
  // through the transfer tool rather than a dead end.
  assert.match(instructions, /## Hand off to a live agent when/);
  assert.match(instructions, /get them to a live agent/); // non-Southwest missing trip
  // No-release wording stays honest even when the transfer tool exists:
  assert.match(instructions, /Never claim you transferred|Never claim a transfer succeeded/);
});
