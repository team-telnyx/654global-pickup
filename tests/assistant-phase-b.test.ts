// Phase B activation preparation — assistant definition files.
//
// assistant.config.phaseB.json + assistant.tools.phaseB.json are the exact
// Phase B assistant definition (atomic update payload pieces). They must
// differ from the Option C baseline ONLY in the hand-off wiring: everything
// else (voice, transcription, telephony, insights, greeting, other tools)
// must stay byte-identical so rollback is a one-request revert.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const OPTION_C_TO = "+18505742312";
const PHASE_B_TO = "sip:dispatch@654global-dispatch.sip.telnyx.com";

function loadJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

// ── Option C baseline must remain untouched (rollback source) ───────────────

test("Option C files keep the working rollback baseline intact", () => {
  const tools = loadJson("src/native-assistant/assistant.tools.json") as {
    tools: Array<Record<string, unknown>>;
  };
  const transfer = tools.tools.find((t) => t.type === "transfer") as {
    transfer: { targets: Array<{ to: string }> };
  };
  assert.equal(transfer.transfer.targets[0].to, OPTION_C_TO);

  const cfg = loadJson("src/native-assistant/assistant.config.json") as { instructions: string };
  assert.match(cfg.instructions, /call arm_ivr_option immediately followed by the transfer tool/);
});

// ── Phase B tool changes ────────────────────────────────────────────────────

test("Phase B transfer tool targets the SIP gateway only", () => {
  const tools = loadJson("src/native-assistant/assistant.tools.phaseB.json") as {
    tools: Array<Record<string, unknown>>;
  };
  const transfers = tools.tools.filter((t) => t.type === "transfer") as Array<{
    transfer: { targets: Array<{ to: string }>; from: string };
  }>;
  assert.equal(transfers.length, 1, "exactly one transfer target");
  assert.equal(transfers[0].transfer.targets.length, 1);
  assert.equal(transfers[0].transfer.targets[0].to, PHASE_B_TO);
  assert.equal(transfers[0].transfer.from, "+14805367303", "caller-visible from is unchanged");
});

test("Phase B transfer description drops the arm_ivr_option instruction", () => {
  const tools = loadJson("src/native-assistant/assistant.tools.phaseB.json") as {
    tools: Array<Record<string, unknown>>;
  };
  const transfer = tools.tools.find((t) => t.type === "transfer") as {
    transfer: { description: string };
  };
  assert.match(transfer.transfer.description, /do not call arm_ivr_option/i);
  assert.doesNotMatch(transfer.transfer.description, /immediately before this tool/i);
  assert.doesNotMatch(transfer.transfer.description, /call arm_ivr_option so the dispatch/i);
});

test("Phase B arm_ivr_option tool is neutralized, not removed", () => {
  const tools = loadJson("src/native-assistant/assistant.tools.phaseB.json") as {
    tools: Array<Record<string, unknown>>;
  };
  const arm = tools.tools.find(
    (t) => (t.webhook as Record<string, unknown> | undefined)?.name === "arm_ivr_option",
  ) as { webhook: { description: string; preset_body_fields: Record<string, unknown> } } | undefined;
  assert.ok(arm, "arm_ivr_option stays present so the assistant definition stays stable");
  assert.match(arm.webhook.description, /do not call this tool/i);
  assert.deepEqual(arm.webhook.preset_body_fields, { callControlId: "{{call_control_id}}" });
});

// ── Phase B instructions ─────────────────────────────────────────────────────

test("Phase B instructions stop the arm-then-transfer flow", () => {
  const cfg = loadJson("src/native-assistant/assistant.config.phaseB.json") as { instructions: string };
  const instructions = cfg.instructions as string;
  assert.doesNotMatch(instructions, /call arm_ivr_option immediately followed by the transfer tool/i);
  assert.doesNotMatch(instructions, /Call arm_ivr_option exactly once per hand-off/i);
  assert.match(instructions, /Do not call arm_ivr_option/);
  // The transfer flow itself, scripted line, and fallback messaging are intact.
  assert.match(instructions, /Then, in the same response, call the transfer tool\./);
  assert.match(instructions, /Of course! Let me connect you with our live dispatch team\. Please stay on the line while I get you through\./);
  assert.match(instructions, /If the transfer does not complete[^.]*— no answer, voicemail, or an error/);
});

// ── Equivalence: only the hand-off wiring may differ ────────────────────────

test("Phase B config differs from Option C ONLY in instructions", () => {
  const c = loadJson("src/native-assistant/assistant.config.json");
  const b = loadJson("src/native-assistant/assistant.config.phaseB.json");
  const differing = Object.keys(c).filter((k) => JSON.stringify(c[k]) !== JSON.stringify(b[k]));
  assert.deepEqual(differing, ["instructions"]);
});

test("Phase B tools differ from Option C ONLY in arm + transfer wiring", () => {
  const c = loadJson("src/native-assistant/assistant.tools.json") as { tools: Array<Record<string, unknown>> };
  const b = loadJson("src/native-assistant/assistant.tools.phaseB.json") as { tools: Array<Record<string, unknown>> };
  assert.equal(c.tools.length, b.tools.length, "same tool count");
  for (let i = 0; i < c.tools.length; i++) {
    const a = c.tools[i];
    const d = b.tools[i];
    const nameA = (a.webhook as Record<string, unknown> | undefined)?.name ?? a.type;
    const nameD = (d.webhook as Record<string, unknown> | undefined)?.name ?? d.type;
    assert.equal(nameA, nameD, `tool ${i} must be the same tool in both files`);
    if (a.type === "webhook" && nameA === "arm_ivr_option") continue; // expected diff
    if (a.type === "transfer") continue; // expected diff
    assert.deepEqual(a, d, `tool ${nameA} must be unchanged`);
  }
});
