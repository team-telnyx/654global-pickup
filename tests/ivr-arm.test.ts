// Step 5B (Option C) — arm_ivr_option webhook tool + IvrDtmfScheduler.
//
// The live experiment proved REST send_dtmf("2") on the transferred outbound
// IVR leg works; these tests cover the automation around it: tool wiring
// (preset call_control_id, never LLM-supplied), the /tools/ivr-arm route's
// auth and validation, and the pure alarm-tick decision logic that guarantees
// one DTMF to one verified leg — with graceful degradation (caller stays
// connected to the IVR) on every failure path.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ASSISTANT_CONNECTION_ID,
  IVR_DESTINATION,
  IVR_OPTION_DIGIT,
  evaluateAlarmTick,
  parseActiveCalls,
  verifyDial,
  resolveApiKeyDetail,
  type SecretsLike,
  type ActorLikeEnv,
  IvrDtmfScheduler,
} from "../src/voice/ivr-scheduler.ts";
import type { ArmState, ActiveCallLeg, IvrApi } from "../src/voice/ivr-scheduler.ts";
import { handleIvrArmRoute, handleIvrProbeRoute } from "../src/voice/ivr-arm.ts";
import { routeRequest } from "../src/index.ts";

const CALLER_CCID = "v3:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const IVR_CCID = "v3:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_CCID = "v3:cccccccccccccccccccccccccccccccccccccccccc";
const SESSION = "11111111-1111-1111-1111-111111111111";

// ── Tool wiring (assistant.tools.json) ──────────────────────────────────────

function armTool(): Record<string, unknown> {
  const tools = JSON.parse(readFileSync("src/native-assistant/assistant.tools.json", "utf8"));
  const found = (tools.tools as Array<Record<string, unknown>>).filter(
    (t) => (t.webhook as Record<string, unknown> | undefined)?.name === "arm_ivr_option",
  );
  assert.equal(found.length, 1, "exactly one arm_ivr_option tool must be configured");
  return found[0];
}

test("Step 5B Option C: arm_ivr_option exists and posts to the Edge tool route", () => {
  const tool = armTool();
  const webhook = tool.webhook as Record<string, unknown>;
  assert.equal(tool.type, "webhook");
  assert.match(webhook.url as string, /\/tools\/ivr-arm$/);
  assert.equal(webhook.method, "POST");
  assert.match(webhook.url as string, /telnyxcompute\.com/);
});

test("Step 5B Option C: call_control_id arrives as a preset field, invisible to the LLM", () => {
  const tool = armTool();
  const webhook = tool.webhook as Record<string, unknown>;
  // The preset field carries the system dynamic variable — templated by the
  // platform, never chosen by the model.
  assert.deepEqual(webhook.preset_body_fields, { callControlId: "{{call_control_id}}" });
  // The model-visible schema must not contain any call-control id field.
  const body = webhook.body_parameters as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(body.properties), []);
});

test("Step 5B Option C: arm tool reuses the shared tools auth secret header", () => {
  const webhook = (armTool().webhook as Record<string, unknown>).headers as Array<Record<string, string>>;
  const auth = webhook.find((h) => h.name === "Authorization");
  assert.match(auth!.value, /tools_auth_secret/);
});

test("Step 5B Option C: transfer tool directs the model to arm first", () => {
  const tools = JSON.parse(readFileSync("src/native-assistant/assistant.tools.json", "utf8"));
  const transfer = (tools.tools as Array<Record<string, unknown>>).find((t) => t.type === "transfer");
  const desc = (transfer as { transfer: { description: string } }).transfer.description;
  assert.match(desc, /arm_ivr_option/i);
  assert.match(desc, /immediately before this tool/i);
  assert.match(desc, /still transfer/i);
});

test("Step 5B Option C: instructions use the arm_ivr_option + native transfer hand-off flow", () => {
  const cfg = JSON.parse(readFileSync("src/native-assistant/assistant.config.json", "utf8"));
  const instructions = cfg.instructions as string;
  // Option C is the only hand-off path: arm_ivr_option immediately before
  // the native transfer, with the exact hand-off line.
  assert.match(instructions, /connect the caller to the live dispatch team/i);
  assert.match(instructions, /call arm_ivr_option immediately followed by the transfer tool/i);
  assert.match(instructions, /Of course! Let me connect you with our live dispatch team\. Please stay on the line while I get you through\./);
  assert.match(instructions, /Call arm_ivr_option exactly once per hand-off/i);
  // dispatch_handoff is fully detached from the instruction path.
  assert.doesNotMatch(instructions, /dispatch_handoff/);
  assert.doesNotMatch(instructions, /stay completely silent/i);
  // Failure handling still falls back to honest messaging.
  assert.match(instructions, /If the transfer does not complete[^.]*— no answer, voicemail, or an error/);
});

// ── /tools/ivr-arm route ────────────────────────────────────────────────────

const SECRET = "test-secret";
const baseEnv = () => ({ TOOLS_AUTH_SECRET: SECRET } as Record<string, unknown>);

function post(path: string, body: unknown, env: Record<string, unknown>): Promise<Response> {
  const req = new Request(`https://fn.test${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return routeRequest(req, env as never);
}

function stubNamespace() {
  const armed: Array<{ name: string; callControlId: string }> = [];
  const probes: number[] = [];
  return {
    armed,
    probes,
    ns: {
      idFromName(name: string) {
        return {
          async arm(callControlId: string) {
            armed.push({ name, callControlId });
          },
          async probe() {
            probes.push(1);
            return { apiKeyConfigured: true, source: "secrets" };
          },
        };
      },
    },
  };
}

test("ivr-arm: rejects without credentials (fail closed)", async () => {
  const res = await routeRequest(
    new Request("https://fn.test/tools/ivr-arm", {
      method: "POST",
      body: JSON.stringify({ callControlId: CALLER_CCID }),
    }),
    baseEnv() as never,
  );
  assert.equal(res.status, 401);
});

test("ivr-arm: rejects wrong bearer token", async () => {
  const res = await post("/tools/ivr-arm", { callControlId: CALLER_CCID }, { TOOLS_AUTH_SECRET: SECRET, WRONG: true });
  // routeRequest uses the env secret; wrong-token path:
  const req = new Request("https://fn.test/tools/ivr-arm", {
    method: "POST",
    headers: { Authorization: "Bearer nope" },
    body: JSON.stringify({ callControlId: CALLER_CCID }),
  });
  const wrong = await handleIvrArmRoute(req, baseEnv() as never);
  assert.equal(wrong.status, 401);
  void res;
});

test("ivr-arm: rejects a malformed call control id (gate on)", async () => {
  const { ns } = stubNamespace();
  const res = await post(
    "/tools/ivr-arm",
    { callControlId: "not-a-ccid" },
    { ...baseEnv(), IVR_SCHEDULER: ns, IVR_ARM_ENABLED: "true" },
  );
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: { code: string } };
  assert.equal(body.error.code, "invalid_params");
});

test("ivr-arm: arms the scheduler actor with the preset call control id (gate explicitly on)", async () => {
  const { ns, armed } = stubNamespace();
  const res = await post(
    "/tools/ivr-arm",
    { callControlId: CALLER_CCID },
    { ...baseEnv(), IVR_SCHEDULER: ns, IVR_ARM_ENABLED: "true" },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string; automation: string };
  assert.equal(body.status, "armed");
  assert.equal(body.automation, "enabled");
  assert.equal(armed.length, 1);
  assert.equal(armed[0].callControlId, CALLER_CCID);
  assert.match(armed[0].name, /^ivr-/);
  // The response must never echo the full call control id.
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes(CALLER_CCID));
});

// ── Phase A: automation safety gate ─────────────────────────────────────────

test("gate: default (unset) never arms the actor and stays behavior-neutral", async () => {
  const { ns, armed } = stubNamespace();
  const res = await post("/tools/ivr-arm", { callControlId: CALLER_CCID }, { ...baseEnv(), IVR_SCHEDULER: ns });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string; automation: string };
  assert.equal(body.status, "armed"); // assistant flow unchanged
  assert.equal(body.automation, "disabled");
  assert.equal(armed.length, 0); // actor never armed → no DTMF schedulable
});

test("gate: explicit \"false\" never arms the actor", async () => {
  const { ns, armed } = stubNamespace();
  const res = await post(
    "/tools/ivr-arm",
    { callControlId: CALLER_CCID },
    { ...baseEnv(), IVR_SCHEDULER: ns, IVR_ARM_ENABLED: "false" },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { automation: string };
  assert.equal(body.automation, "disabled");
  assert.equal(armed.length, 0);
});

test("gate: any other value than exactly \"true\" stays disabled", async () => {
  const { ns, armed } = stubNamespace();
  for (const value of ["TRUE", "True", "1", "on", " enabled "]) {
    const res = await post(
      "/tools/ivr-arm",
      { callControlId: CALLER_CCID },
      { ...baseEnv(), IVR_SCHEDULER: ns, IVR_ARM_ENABLED: value },
    );
    assert.equal(res.status, 200, `value ${JSON.stringify(value)} must stay disabled`);
    const body = (await res.json()) as { automation: string };
    assert.equal(body.automation, "disabled");
  }
  assert.equal(armed.length, 0);
});

// ── Phase B conflict guard: gateway flag disables arming ────────────────────

test("gateway flag on: arming is refused with the assistant-expected response", async () => {
  const { ns, armed } = stubNamespace();
  const res = await post(
    "/tools/ivr-arm",
    { callControlId: CALLER_CCID },
    { ...baseEnv(), IVR_SCHEDULER: ns, IVR_ARM_ENABLED: "true", DISPATCH_GATEWAY_ENABLED: "true" },
  );
  assert.equal(res.status, 200); // assistant flow unchanged
  const body = (await res.json()) as { status: string; automation: string; message: string };
  assert.equal(body.status, "armed");
  assert.equal(body.automation, "disabled");
  assert.match(body.message, /gateway/i);
  assert.equal(armed.length, 0); // scheduler actor never touched → no DTMF schedulable
});

test("gateway flag on: the refusal wins over arming (strict \"true\" value)", async () => {
  const { ns, armed } = stubNamespace();
  const res = await post(
    "/tools/ivr-arm",
    { callControlId: CALLER_CCID },
    { ...baseEnv(), IVR_SCHEDULER: ns, IVR_ARM_ENABLED: "true", DISPATCH_GATEWAY_ENABLED: "true" },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { automation: string };
  assert.equal(body.automation, "disabled");
  assert.equal(armed.length, 0);
});

test("gateway flag off: Option C arming is restored with no code change", async () => {
  const { ns, armed } = stubNamespace();
  const res = await post(
    "/tools/ivr-arm",
    { callControlId: CALLER_CCID },
    { ...baseEnv(), IVR_SCHEDULER: ns, IVR_ARM_ENABLED: "true", DISPATCH_GATEWAY_ENABLED: "false" },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { automation: string };
  assert.equal(body.automation, "enabled");
  assert.equal(armed.length, 1);
});

// ── Phase A: credential resolution (the no_api_key fix) ─────────────────────

const secretsOf = (key: string): SecretsLike => ({
  get: async (handle: string) => {
    if (handle !== "TELNYX_API_KEY") throw new Error("unknown handle");
    return key;
  },
});

test("resolveApiKeyDetail: explicit env binding wins", async () => {
  const r = await resolveApiKeyDetail({ TELNYX_API_KEY: "k-env" }, secretsOf("k-secrets"), {});
  assert.deepEqual(r, { key: "k-env", source: "env" });
});

test("resolveApiKeyDetail: process.env is the local-dev source", async () => {
  const r = await resolveApiKeyDetail(null, secretsOf("k-secrets"), { TELNYX_API_KEY: "k-proc" });
  assert.deepEqual(r, { key: "k-proc", source: "process" });
});

test("resolveApiKeyDetail: ambient SECRETS accessor is the deployed-runtime fix", async () => {
  // No env binding, no process.env — exactly the deployed actor context that
  // failed with no_api_key before the fix.
  const r = await resolveApiKeyDetail(null, secretsOf("k-secrets"), null);
  assert.deepEqual(r, { key: "k-secrets", source: "secrets" });
});

test("resolveApiKeyDetail: secrets error is swallowed (fail closed)", async () => {
  const r = await resolveApiKeyDetail(
    null,
    { get: async () => { throw new Error("SecretsNotConfiguredError"); } },
    null,
  );
  assert.deepEqual(r, { key: null, source: "none" });
});

test("resolveApiKeyDetail: no source has the key → null (fail closed)", async () => {
  const r = await resolveApiKeyDetail(null, null, null);
  assert.deepEqual(r, { key: null, source: "none" });
});

test("resolveApiKeyDetail: empty-string values never resolve", async () => {
  assert.equal((await resolveApiKeyDetail({ TELNYX_API_KEY: "" }, null, {})).key, null);
  assert.equal((await resolveApiKeyDetail(null, null, { TELNYX_API_KEY: "" })).key, null);
});

// ── Phase A: actor probe (credential verification, value never exposed) ─────

function probeActor(envLike: ActorLikeEnv | null, secretsLike?: SecretsLike | null) {
  const actor = new IvrDtmfScheduler({} as never, envLike ?? {});
  actor.secretsOverride = secretsLike ?? null;
  return actor.probe();
}

test("probe: deployed-context shape — resolves via SECRETS without exposing the value", async () => {
  const r = await probeActor(null, secretsOf("secret-value-never-logged"));
  assert.deepEqual(r, { apiKeyConfigured: true, source: "secrets" });
});

test("probe: unresolvable key reports apiKeyConfigured=false", async () => {
  const r = await probeActor(null, null);
  assert.deepEqual(r, { apiKeyConfigured: false, source: "none" });
});

test("probe route: bearer-protected", async () => {
  const req = new Request("https://fn.test/debug/ivr/probe");
  const res = await handleIvrProbeRoute(req, baseEnv() as never);
  assert.equal(res.status, 401);
});

test("probe route: reports apiKeyConfigured, never the key", async () => {
  const { ns } = stubNamespace();
  const req = new Request("https://fn.test/debug/ivr/probe", {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  const res = await handleIvrProbeRoute(req, { ...baseEnv(), IVR_SCHEDULER: ns } as never);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string; apiKeyConfigured: boolean; source: string };
  assert.equal(body.status, "ok");
  assert.equal(body.apiKeyConfigured, true);
  assert.equal(body.source, "secrets");
  // No secret material anywhere in the response.
  assert.ok(!JSON.stringify(body).includes("k-secrets"));
});

test("probe route: 503 when the scheduler binding is absent", async () => {
  const req = new Request("https://fn.test/debug/ivr/probe", {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  const res = await handleIvrProbeRoute(req, baseEnv() as never);
  assert.equal(res.status, 503);
});

test("ivr-arm: 503 (dormant) when the scheduler binding is absent and automation is enabled", async () => {
  const res = await post(
    "/tools/ivr-arm",
    { callControlId: CALLER_CCID },
    { ...baseEnv(), IVR_ARM_ENABLED: "true" },
  );
  assert.equal(res.status, 503);
});

// ── Alarm-tick decision logic ───────────────────────────────────────────────

function armState(over: Partial<ArmState> = {}): ArmState {
  return {
    callerCallControlId: CALLER_CCID,
    armedAt: Date.now() - 20_000,
    settledAt: null,
    outcome: null,
    polls: 0,
    preTransferProven: false,
    ...over,
  };
}

function legs(answeredSecsAgo: number | null, withIvrLeg = true) {
  const nowSecs = Math.floor(Date.now() / 1000);
  const out: ActiveCallLeg[] = [{ call_control_id: CALLER_CCID, call_leg_id: "caller", call_session_id: SESSION, answered_timestamp: nowSecs - 60 }];
  if (withIvrLeg) {
    out.push({
      call_control_id: IVR_CCID,
      call_leg_id: "ivr-leg",
      call_session_id: SESSION,
      answered_timestamp: answeredSecsAgo === null ? null : nowSecs - answeredSecsAgo,
    });
  }
  return out;
}

test("scheduler: fires exactly once when leg is verified and dwell has elapsed", () => {
  const tick = evaluateAlarmTick(armState(), legs(10), "verified", Date.now());
  assert.equal(tick.action, "fire");
});

test("scheduler: waits while the IVR dwell is not yet satisfied", () => {
  const tick = evaluateAlarmTick(armState(), legs(3), "verified", Date.now());
  assert.equal(tick.action, "retry");
  assert.ok(tick.delayMs! > 0 && tick.delayMs! <= 9_500);
});

test("scheduler: waits while dial events have not verified the destination", () => {
  const tick = evaluateAlarmTick(armState(), legs(10), "pending", Date.now());
  assert.equal(tick.action, "retry");
});

test("scheduler: never fires on an ambiguous leg set", () => {
  const nowSecs = Math.floor(Date.now() / 1000);
  const many = [
    ...legs(10),
    { call_control_id: OTHER_CCID, call_leg_id: "x", call_session_id: SESSION, answered_timestamp: nowSecs },
  ];
  const tick = evaluateAlarmTick(armState(), many, "verified", Date.now());
  assert.equal(tick.action, "abort");
  assert.equal(tick.reason, "ambiguous");
});

test("scheduler: aborts when the destination verification fails", () => {
  const tick = evaluateAlarmTick(armState(), legs(10), "mismatch", Date.now());
  assert.equal(tick.action, "abort");
  assert.equal(tick.reason, "wrong_target");
});

test("scheduler: aborts when the caller leg is gone (call over)", () => {
  const tick = evaluateAlarmTick(armState(), [], "pending", Date.now());
  assert.equal(tick.action, "abort");
  assert.equal(tick.reason, "caller_gone");
});

test("scheduler: aborts when the transfer leg vanished before firing", () => {
  const state = armState({ armedAt: Date.now() - 200_000 });
  const tick = evaluateAlarmTick(state, legs(null), "verified", Date.now());
  assert.equal(tick.action, "abort");
  assert.equal(tick.reason, "ivr_not_answered");
});

test("scheduler: unverified dial past the deadline gives up gracefully", () => {
  const state = armState({ armedAt: Date.now() - 151_000 });
  const tick = evaluateAlarmTick(state, legs(10), "pending", Date.now());
  assert.equal(tick.action, "abort");
});

test("scheduler: already-settled arms never fire again", () => {
  const tick = evaluateAlarmTick(armState({ settledAt: Date.now(), outcome: "sent" }), legs(10), "verified", Date.now());
  assert.equal(tick.action, "abort");
  assert.equal(tick.reason, "already_settled");
});

// ── Payload parsing + dial verification ────────────────────────────────────

test("parseActiveCalls tolerates junk payloads", () => {
  assert.deepEqual(parseActiveCalls(undefined), []);
  assert.deepEqual(parseActiveCalls({ data: "nope" }), []);
  assert.deepEqual(parseActiveCalls({ data: [null, {}] }).length, 0);
  assert.deepEqual(parseActiveCalls({ data: legs(5) }).length, 2);
});

test("verifyDial: dial event naming the dispatch number is verified", () => {
  const events = {
    data: [{ name: "dial", payload: { to: "+18505742312", from: "+14805367303" } }],
  };
  assert.equal(verifyDial(events), "verified");
});

test("verifyDial: dial event to any other number is a mismatch (never send)", () => {
  const events = { data: [{ name: "dial", payload: { to: "+19999999999" } }] };
  assert.equal(verifyDial(events), "mismatch");
});

test("verifyDial: the Phase B SIP gateway destination is a mismatch (never send)", () => {
  const events = {
    data: [{ name: "dial", payload: { to: "sip:dispatch@654global-dispatch.sip.telnyx.com" } }],
  };
  assert.equal(verifyDial(events), "mismatch");
});

test("verifyDial: formatted destination numbers normalize to verified", () => {
  const events = { data: [{ name: "dial", payload: { to: "tel:+18505742312" } }] };
  assert.equal(verifyDial(events), "verified");
});

test("verifyDial: missing dial events are pending (pipeline lag)", () => {
  assert.equal(verifyDial({ data: [{ name: "call_answered" }] }), "pending");
  assert.equal(verifyDial(undefined), "pending");
});

// ── Constants sanity ───────────────────────────────────────────────────────

test("scheduler constants: destination, digit, connection", () => {
  assert.equal(IVR_DESTINATION, "+18505742312");
  assert.equal(IVR_OPTION_DIGIT, "2");
  assert.equal(ASSISTANT_CONNECTION_ID, "3092599363952706751");
});

// ── Pre-transfer provenance (fast path) ────────────────────────────────────

test("transfer tool config: single server-pinned destination matches IVR_DESTINATION", () => {
  const tools = JSON.parse(readFileSync("src/native-assistant/assistant.tools.json", "utf8"));
  const transfer = (tools.tools as Array<Record<string, unknown>>).find(
    (t) => t.type === "transfer",
  ) as { transfer: { targets: Array<{ to: string }>; from: string } } | undefined;
  assert.ok(transfer, "transfer tool must exist");
  assert.equal(transfer.transfer.targets.length, 1, "exactly one transfer target");
  assert.equal(transfer.transfer.targets[0].to, IVR_DESTINATION);
});

test("arm tool config: only the server-templated callControlId is preset", () => {
  const tools = JSON.parse(readFileSync("src/native-assistant/assistant.tools.json", "utf8"));
  const arm = (tools.tools as Array<Record<string, unknown>>).find(
    (t) => (t.webhook as Record<string, unknown> | undefined)?.name === "arm_ivr_option",
  ) as { webhook: { body_parameters: { properties: Record<string, unknown> }; preset_body_fields: Record<string, unknown> } } | undefined;
  assert.ok(arm, "arm_ivr_option tool must exist");
  assert.deepEqual(arm.webhook.body_parameters.properties, {}, "LLM cannot supply body parameters");
  assert.deepEqual(Object.keys(arm.webhook.preset_body_fields), ["callControlId"]);
});

function fakeActorStorage() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    async get<T>(k: string) { return map.get(k) as T | undefined; },
    async put<T>(k: string, v: T) { map.set(k, v); },
    async setAlarm(w: number) { alarm = w; },
    async getAlarm() { return alarm; },
    async deleteAlarm() { alarm = null; },
    _alarm: () => alarm,
    _map: map,
  };
}

type FakeApi = {
  calls: string[];
  api: IvrApi;
};

function fakeIvrApi(over: {
  activeCalls?: unknown;
  events?: unknown | Error;
} = {}): FakeApi {
  const calls: string[] = [];
  const api: IvrApi = {
    listActiveCalls: async () => {
      calls.push("listActiveCalls");
      return over.activeCalls ?? { data: [] };
    },
    listLegEvents: async () => {
      calls.push("listLegEvents");
      if (over.events instanceof Error) throw over.events;
      return over.events ?? { data: [] };
    },
    sendDtmf: async (_ccid: string, _cmd: string) => {
      calls.push("sendDtmf");
      return "ok";
    },
  };
  return { calls, api };
}

function snapshotLegs(sibling: boolean) {
  const nowSecs = Math.floor(Date.now() / 1000);
  const out: ActiveCallLeg[] = [
    { call_control_id: CALLER_CCID, call_leg_id: "caller", call_session_id: SESSION, answered_timestamp: nowSecs - 60 },
  ];
  if (sibling) {
    out.push({ call_control_id: IVR_CCID, call_leg_id: "ivr-leg", call_session_id: SESSION, answered_timestamp: null });
  }
  return { data: out };
}

async function armWith(api: IvrApi, callerCallControlId = CALLER_CCID) {
  const storage = fakeActorStorage();
  const actor = new IvrDtmfScheduler({ storage } as never, {});
  actor.apiOverride = api;
  await actor.arm(callerCallControlId);
  const state = await storage.get<ArmState>("arm");
  return { storage, state };
}

test("arm snapshot: clean session (no sibling) proves pre-transfer arming", async () => {
  const f = fakeIvrApi({ activeCalls: snapshotLegs(false) });
  const { state } = await armWith(f.api);
  assert.equal(state?.preTransferProven, true);
  assert.ok(f.calls.includes("listActiveCalls"));
});

test("arm snapshot: sibling already present, or caller missing, or API failure → fallback", async () => {
  const withSibling = fakeIvrApi({ activeCalls: snapshotLegs(true) });
  const { state: s1 } = await armWith(withSibling.api);
  assert.equal(s1?.preTransferProven, false);

  const noCaller = fakeIvrApi({
    activeCalls: { data: [{ call_control_id: OTHER_CCID, call_leg_id: "x", call_session_id: SESSION, answered_timestamp: null }] },
  });
  const { state: s2 } = await armWith(noCaller.api);
  assert.equal(s2?.preTransferProven, false);

  const apiError = fakeIvrApi({ activeCalls: new Error("boom") });
  const { state: s3 } = await armWith(apiError.api);
  assert.equal(s3?.preTransferProven, false);
});

test("arm snapshot: caller leg not found without a session still stores state", async () => {
  const f = fakeIvrApi({ activeCalls: { data: [] } });
  const { state } = await armWith(f.api);
  assert.equal(state?.preTransferProven, false);
  assert.equal(state?.callerCallControlId, CALLER_CCID);
});

function provenState(over: Partial<ArmState> = {}): ArmState {
  return armState({ preTransferProven: true, ...over });
}

test("Option C preserved: with the gateway flag off, the fast path makes zero call-events fetches", async () => {
  // Flag off (or absent from the actor env): the pre-transfer-proven arm
  // fires without fetching events — identical to the pre-Phase-B behavior.
  const { calls, api } = fakeIvrApi({
    activeCalls: { data: legs(10) },
    events: { data: [{ name: "dial", payload: { to: "+19999999999" } }] },
  });
  const storage = fakeActorStorage();
  await storage.put("arm", provenState());
  const actor = new IvrDtmfScheduler({ storage } as never, {});
  actor.apiOverride = api;
  await actor.alarm({} as never);
  assert.ok(calls.includes("sendDtmf"), "Option C fast path must still fire");
  assert.ok(!calls.includes("listLegEvents"), "no events fetch while the gateway flag is off");
});

test("Phase B guard: with the gateway flag on, a definitive dial mismatch aborts", async () => {
  // Phase B: the sibling leg was dialed to the SIP gateway, not the dispatch
  // IVR. A stale armed scheduler must settle wrong_target without sending.
  const events = {
    data: [{ name: "dial", payload: { to: "sip:dispatch@654global-dispatch.sip.telnyx.com" } }],
  };
  const { calls, api } = fakeIvrApi({
    activeCalls: { data: legs(10) },
    events,
  });
  const storage = fakeActorStorage();
  await storage.put("arm", provenState());
  const actor = new IvrDtmfScheduler({ storage } as never, { DISPATCH_GATEWAY_ENABLED: "true" });
  actor.apiOverride = api;
  await actor.alarm({} as never);
  assert.ok(!calls.includes("sendDtmf"), "DTMF must never be sent at the gateway leg");
  const state = await storage.get<ArmState>("arm");
  assert.equal(state?.outcome, "wrong_target");
  assert.ok(state?.settledAt, "arm must be settled (alarm cleared)");
});

test("Phase B guard: fetch failure is tolerated — the proven fast path still fires", async () => {
  const { calls, api } = fakeIvrApi({
    activeCalls: { data: legs(10) },
    events: new Error("events unavailable"),
  });
  const storage = fakeActorStorage();
  await storage.put("arm", provenState());
  const actor = new IvrDtmfScheduler({ storage } as never, { DISPATCH_GATEWAY_ENABLED: "true" });
  actor.apiOverride = api;
  await actor.alarm({} as never);
  assert.ok(calls.includes("sendDtmf"), "a failed events fetch must not block the fast path");
  assert.ok(calls.includes("listLegEvents"), "events are opportunistically fetched when proven");
});

test("Phase B guard: verified IVR events on the fast path fire as usual", async () => {
  const events = { data: [{ name: "dial", payload: { to: "+18505742312" } }] };
  const { calls, api } = fakeIvrApi({
    activeCalls: { data: legs(10) },
    events,
  });
  const storage = fakeActorStorage();
  await storage.put("arm", provenState());
  const actor = new IvrDtmfScheduler({ storage } as never, { DISPATCH_GATEWAY_ENABLED: "true" });
  actor.apiOverride = api;
  await actor.alarm({} as never);
  assert.ok(calls.includes("sendDtmf"), "verified IVR dial still fires");
  const state = await storage.get<ArmState>("arm");
  assert.equal(state?.outcome, "sent");
});

test("Phase B guard: pending events (lag) still fire — Option C timing preserved", async () => {
  const { calls, api } = fakeIvrApi({
    activeCalls: { data: legs(10) },
    events: { data: [{ name: "call_answered" }] }, // no dial event yet
  });
  const storage = fakeActorStorage();
  await storage.put("arm", provenState());
  const actor = new IvrDtmfScheduler({ storage } as never, { DISPATCH_GATEWAY_ENABLED: "true" });
  actor.apiOverride = api;
  await actor.alarm({} as never);
  assert.ok(calls.includes("sendDtmf"), "pending verdict must not delay the proven fast path");
});

test("fast path: dwell respected — answered 3s ago waits for the 9.5s window", () => {
  const tick = evaluateAlarmTick(provenState(), legs(3), "pending", Date.now());
  assert.equal(tick.action, "retry");
  assert.ok((tick.delayMs ?? 0) > 0 && (tick.delayMs ?? 0) <= 9_500);
  const later = evaluateAlarmTick(provenState(), legs(10), "pending", Date.now());
  assert.equal(later.action, "fire");
});

test("fast path does not override answered/dwell gates: unanswered leg keeps waiting", () => {
  const tick = evaluateAlarmTick(provenState(), legs(null), "pending", Date.now());
  assert.notEqual(tick.action, "fire");
  assert.equal((tick as { action: string; reason?: string }).reason, "ivr_not_answered");
});

test("fallback mode (not proven): unverified events keep polling; mismatch aborts", () => {
  const pending = evaluateAlarmTick(armState(), legs(10), "pending", Date.now());
  assert.equal(pending.action, "retry");
  assert.equal(pending.reason, "dial_unverified");
  const mismatch = evaluateAlarmTick(armState(), legs(10), "mismatch", Date.now());
  assert.equal(mismatch.action, "abort");
  assert.equal(mismatch.reason, "wrong_target");
});

test("edge cases unchanged: missing leg → no_transfer_leg; ambiguous → abort; caller gone → abort", () => {
  const missing = evaluateAlarmTick(provenState(), [{ ...legs(10)[0] }], "pending", Date.now());
  assert.equal(missing.reason, "no_transfer_leg");
  const many = [...legs(10), { ...legs(10)[1], call_control_id: OTHER_CCID }];
  const ambiguous = evaluateAlarmTick(provenState(), many, "pending", Date.now());
  assert.equal(ambiguous.action, "abort");
  assert.equal(ambiguous.reason, "ambiguous");
  const gone = evaluateAlarmTick(provenState(), [], "pending", Date.now());
  assert.equal(gone.action, "abort");
  assert.equal(gone.reason, "caller_gone");
});

test("idempotency preserved: settled arm never fires again, even when proven", () => {
  const tick = evaluateAlarmTick(
    provenState({ settledAt: Date.now(), outcome: "sent" }),
    legs(10),
    "pending",
    Date.now(),
  );
  assert.equal(tick.action, "abort");
  assert.equal(tick.reason, "already_settled");
});

