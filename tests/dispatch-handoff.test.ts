// DispatchHandoff — Phase B private IVR gateway tests.
// Covers: the pure gateway tick/event decision logic, the actor's full happy
// path (filler → dial → DTMF → bridge) and its fallbacks (dial failure, RC
// hangup, caller hangup, deadline), idempotency, the REST dial body (no
// link_to, marker + owner id), the permanently inert /tools/dispatch-handoff
// route, and the feature-gated webhook routing (gateway events never reach the
// regular agent flow while the flag is off).

import test from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_AFTER_DTMF_MS,
  BRIDGE_POLL_MS,
  FILLER_INITIAL,
  FILLER_UPDATE,
  FILLER_UPDATE_GAP_MS,
  GATEWAY_CONNECTION_ID,
  GATEWAY_SIP_HOST,
  HANDOFF_CALLER_ID,
  HANDOFF_DEADLINE_MS,
  HANDOFF_DIVERSION_NUMBER,
  IVR_DIAL_TIMEOUT_SECS,
  DispatchHandoff,
  STALE_TRANSFER_OUTCOME,
  createHandoffApi,
  decideOutboundLegEvent,
  evaluateGatewayTick,
  findGatewayLegs,
  fillerDue,
  handleGatewayEvent,
  isDefinitiveDialRejection,
  sanitizeDialError,
  sanitizeCallerNumber,
  callerNumberFromCustomHeaders,
  type GatewayEventDecision,
  type HandoffAction,
  type HandoffApi,
} from "../src/voice/dispatch-handoff.ts";
import type { HandoffState } from "../src/voice/dispatch-handoff.ts";
import { IVR_DESTINATION, IVR_DWELL_MS, IVR_OPTION_DIGIT } from "../src/voice/ivr-scheduler.ts";
import { handleDispatchHandoffRoute } from "../src/voice/dispatch-handoff-route.ts";
import { gatewayOwnerFromClientState, isGatewayCall, isOutboundLeg, HANDOFF_OUTBOUND_MARKER } from "../src/voice/webhook.ts";
import { routeRequest } from "../src/index.ts";
import type { ActiveCallLeg } from "../src/voice/ivr-scheduler.ts";

const CALLER_CCID = "v3:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RC_CCID = "v3:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_CCID = "v3:cccccccccccccccccccccccccccccccccccccccccc";
const SECRET = "test-secret";
const VOICE = "Telnyx.Test.Voice";
const T = 1_000_000; // fixed "now" for pure-logic tests

// ── Fixtures ─────────────────────────────────────────────────────────────────

function state(over: Partial<HandoffState> = {}): HandoffState {
  return {
    callerCallControlId: CALLER_CCID,
    ttsVoice: VOICE,
    startedAt: T - 30_000,
    settledAt: null,
    outcome: null,
    phase: "dialing",
    callerNumber: null,
    rcCallControlId: null,
    rcAnsweredAt: null,
    gwAnsweredAt: null,
    dtmfSentAt: null,
    fillerSpoken: 2, // filler complete by default; phase tests see fillerDue(null)
    fillerPlaying: false,
    fillerLastIssuedAt: null,
    fillerLastEndedAt: null,
    rcMissingPolls: 0,
    callerMissingPolls: 0,
    polls: 0,
    fallbackTries: 0,
    lastError: null,
    dialStatus: null,
    ...over,
  };
}

function legs(opts: {
  caller?: boolean;
  rc?: boolean;
  callerAnsweredSecsAgo?: number | null;
  rcAnsweredSecsAgo?: number | null;
  extra?: Array<{ ccid: string; leg: string }>;
} = {}): ActiveCallLeg[] {
  const nowSecs = Math.floor(T / 1000);
  const out: ActiveCallLeg[] = [];
  if (opts.caller !== false) {
    out.push({
      call_control_id: CALLER_CCID,
      call_leg_id: "caller",
      call_session_id: "s-caller",
      answered_timestamp: opts.callerAnsweredSecsAgo === undefined || opts.callerAnsweredSecsAgo === null
        ? null
        : nowSecs - opts.callerAnsweredSecsAgo,
    });
  }
  if (opts.rc) {
    out.push({
      call_control_id: RC_CCID,
      call_leg_id: "rc-leg",
      call_session_id: "s-rc",
      answered_timestamp: opts.rcAnsweredSecsAgo === undefined || opts.rcAnsweredSecsAgo === null
        ? null
        : nowSecs - opts.rcAnsweredSecsAgo,
    });
  }
  for (const e of opts.extra ?? []) {
    out.push({ call_control_id: e.ccid, call_leg_id: e.leg, call_session_id: "s-x", answered_timestamp: null });
  }
  return out;
}

// ── identity helpers ─────────────────────────────────────────────────────────

test("isGatewayCall: SIP to with the gateway host → true", () => {
  assert.equal(isGatewayCall({ to: `+14805367303@${GATEWAY_SIP_HOST}` }), true);
  assert.equal(isGatewayCall({ to: `dispatch@${GATEWAY_SIP_HOST}` }), true);
});

test("isGatewayCall: object-form to with the gateway host → true", () => {
  assert.equal(isGatewayCall({ to: { user: "dispatch", host: GATEWAY_SIP_HOST, port: "5060" } }), true);
  assert.equal(isGatewayCall({ to: { host: GATEWAY_SIP_HOST } }), true);
  assert.equal(isGatewayCall({ to: { user: "someone", host: "other.example.com" } }), false);
  assert.equal(isGatewayCall({ to: { phone_number: "+18505742312" } }), false);
});

test("isGatewayCall: other destinations → false", () => {
  assert.equal(isGatewayCall({ to: "+18505742312" }), false);
  assert.equal(isGatewayCall({ to: "+15551234567@example-voip.example.com" }), false);
  assert.equal(isGatewayCall({}), false);
});

test("gatewayOwnerFromClientState: marked dial with an owner → owner id", () => {
  const cs = btoa(JSON.stringify({ purpose: HANDOFF_OUTBOUND_MARKER, gateway: CALLER_CCID }));
  assert.equal(gatewayOwnerFromClientState({ client_state: cs }), CALLER_CCID);
});

test("gatewayOwnerFromClientState: legacy marker without owner, or other purposes → null", () => {
  const legacy = btoa(JSON.stringify({ purpose: HANDOFF_OUTBOUND_MARKER }));
  assert.equal(gatewayOwnerFromClientState({ client_state: legacy }), null);
  const other = btoa(JSON.stringify({ purpose: "gateway_filler" }));
  assert.equal(gatewayOwnerFromClientState({ client_state: other }), null);
  assert.equal(gatewayOwnerFromClientState({}), null);
});

test("isOutboundLeg: guard behavior unchanged (direction + legacy marker)", () => {
  assert.equal(isOutboundLeg({ direction: "outgoing" }), true);
  assert.equal(isOutboundLeg({ client_state: btoa(JSON.stringify({ purpose: HANDOFF_OUTBOUND_MARKER })) }), true);
  assert.equal(isOutboundLeg({ direction: "incoming" }), false);
  assert.equal(isOutboundLeg({}), false);
});

test("constants: gateway identity is pinned", () => {
  assert.equal(GATEWAY_CONNECTION_ID, "3092480375012722235");
  assert.equal(HANDOFF_CALLER_ID, "+14805367303");
  assert.equal(IVR_DIAL_TIMEOUT_SECS, 30);
});

// ── findGatewayLegs / filler scheduling ──────────────────────────────────────

test("findGatewayLegs: finds both legs when present", () => {
  const view = findGatewayLegs(state({ rcCallControlId: RC_CCID }), legs({ caller: true, rc: true }));
  assert.equal(view.caller?.call_control_id, CALLER_CCID);
  assert.equal(view.rc?.call_control_id, RC_CCID);
});

test("findGatewayLegs: rc missing and rc not dialed are distinguishable", () => {
  const missing = findGatewayLegs(state({ rcCallControlId: RC_CCID }), legs({}));
  assert.equal(missing.rc, null);
  const undialed = findGatewayLegs(state({ rcCallControlId: null }), legs({ caller: true, rc: true }));
  assert.equal(undialed.rc, null);
});

test("filler: initial once the gateway leg answers, single update after a gap", () => {
  const s = state({ fillerSpoken: 0, gwAnsweredAt: T - 100, fillerPlaying: true });
  assert.equal(fillerDue(s, T), null); // still playing
  const silent = { ...s, fillerPlaying: false };
  assert.equal(fillerDue(silent, T), FILLER_INITIAL);
  assert.equal(fillerDue({ ...silent, fillerSpoken: 1 }, T), null);
  const update = {
    ...silent,
    fillerSpoken: 1,
    fillerLastEndedAt: T - FILLER_UPDATE_GAP_MS,
  };
  assert.equal(fillerDue(update, T), FILLER_UPDATE);
  assert.equal(fillerDue({ ...update, fillerSpoken: 2 }, T), null);
});

test("filler: the first line is the requested long copy", () => {
  assert.equal(
    FILLER_INITIAL,
    "Thank you for calling 654Global. We specialize in ground transportation for airline crews, " +
      "helping coordinate airport pickups and transfers. We're always here when you need us, making " +
      "sure your journey is smooth and stress-free. Please stay on the line while we connect you " +
      "with our live dispatch team.",
  );
});

test("filler: the first line comfortably outlasts the entire waiting window", () => {
  // The caller must hear continuous audio from the gateway answer until the
  // bridge. Worst case wait: dial lag (~5 s) + RC answer + DTMF dwell (9.5 s)
  // + bridge delay (2.5 s). At a conservative ~12 spoken chars/second, the
  // filler must be at least that long.
  const worstCaseWaitMs = 5_000 + IVR_DWELL_MS + BRIDGE_AFTER_DTMF_MS;
  const minChars = Math.ceil((worstCaseWaitMs / 1000) * 12);
  assert.ok(
    FILLER_INITIAL.length >= minChars,
    `filler has ${FILLER_INITIAL.length} chars, needs >= ${minChars} to cover the wait`,
  );
});

test("bridge delay: short so the RC announcement is still playing at bridge time", () => {
  // The post-DTMF delay must be brief (the old 12 s settle let the dispatch
  // queue's announcement finish privately on the RC leg before the caller
  // was bridged in). It must also stay long enough for the IVR to route.
  assert.ok(BRIDGE_AFTER_DTMF_MS >= 1_500, "too short — the IVR may not have routed yet");
  assert.ok(BRIDGE_AFTER_DTMF_MS <= 5_000, "too long — the announcement would finish first");
});

test("filler: update falls back to the issued timestamp when the ended event is lost", () => {
  const s = state({
    fillerSpoken: 1,
    fillerPlaying: false,
    fillerLastIssuedAt: T - FILLER_UPDATE_GAP_MS,
    fillerLastEndedAt: null,
    gwAnsweredAt: T - 60_000,
  });
  assert.equal(fillerDue(s, T), FILLER_UPDATE);
});

// ── tick decisions ───────────────────────────────────────────────────────────

test("tick dialing: nothing captured yet → fast retry", () => {
  const d = evaluateGatewayTick(state(), legs({}), T);
  assert.equal(d.action, "retry");
});

test("tick dialing: dial response captured → waiting_rc", () => {
  const d = evaluateGatewayTick(state({ rcCallControlId: RC_CCID }), legs({ rc: true }), T);
  assert.equal(d.action, "retry");
  assert.equal((d as { patch?: Partial<HandoffState> }).patch?.phase, "waiting_rc");
});

test("tick waiting: rc ringing → retry; rc answered → dwell countdown; dwell elapsed → one DTMF", () => {
  const ringing = evaluateGatewayTick(state({ rcCallControlId: RC_CCID }), legs({ rc: true }), T);
  assert.equal(ringing.action, "retry");

  // adopt the answer time from the snapshot (covers a lost answered webhook)
  const answered = legs({ rc: true, rcAnsweredSecsAgo: 2 });
  const adopted = evaluateGatewayTick(
    state({ rcCallControlId: RC_CCID, phase: "waiting_rc" }),
    answered,
    T,
  ) as { patch?: Partial<HandoffState> };
  assert.equal(adopted.patch?.phase, "navigating");

  const dwellDone = evaluateGatewayTick(
    state({ rcCallControlId: RC_CCID, phase: "navigating", rcAnsweredAt: T - IVR_DWELL_MS - 1 }),
    legs({ rc: true }),
    T,
  ) as { action: string; callControlId: string; commandId: string };
  assert.equal(dwellDone.action, "dtmf");
  assert.equal(dwellDone.callControlId, RC_CCID);
  assert.equal(dwellDone.commandId, `handoff-dtmf-${RC_CCID}`);
});

test("tick navigating: dwell remaining → retry with the exact remaining delay", () => {
  const s = state({ rcCallControlId: RC_CCID, phase: "navigating", rcAnsweredAt: T - IVR_DWELL_MS + 1000 });
  const d = evaluateGatewayTick(s, legs({ rc: true }), T) as { action: string; delayMs?: number };
  assert.equal(d.action, "retry");
  assert.equal(d.delayMs, 1000);
});

test("tick: rc leg gone for 3 polls before the bridge → fallback + rc cleanup", () => {
  const d = evaluateGatewayTick(
    state({ rcCallControlId: RC_CCID, phase: "navigating", rcAnsweredAt: T - 1000, rcMissingPolls: 2 }),
    legs({}),
    T,
  ) as { action: string; hangupRc?: string | null };
  assert.equal(d.action, "fallback");
  assert.equal(d.hangupRc, RC_CCID);
});

test("tick: caller leg gone for 3 polls → settle caller_gone + rc cleanup", () => {
  const d = evaluateGatewayTick(
    state({ rcCallControlId: RC_CCID, phase: "navigating", callerMissingPolls: 2 }),
    legs({ caller: false, rc: true }),
    T,
  ) as { action: string; outcome?: string; hangupRc?: string | null };
  assert.equal(d.action, "settle");
  assert.equal(d.outcome, "caller_gone");
  assert.equal(d.hangupRc, RC_CCID);
});

test("tick bridging: inside the settle window → retry; after → bridge", () => {
  const s = state({
    rcCallControlId: RC_CCID,
    phase: "bridging",
    dtmfSentAt: T - BRIDGE_AFTER_DTMF_MS + 2000,
  });
  assert.equal(evaluateGatewayTick(s, legs({ rc: true }), T).action, "retry");
  const ready = { ...s, dtmfSentAt: T - BRIDGE_AFTER_DTMF_MS - 1 };
  const d = evaluateGatewayTick(ready, legs({ rc: true }), T) as { action: string; caller: string; rc: string; stopCallerAudio: boolean };
  assert.equal(d.action, "bridge");
  assert.equal(d.caller, CALLER_CCID);
  assert.equal(d.rc, RC_CCID);
  assert.equal(d.stopCallerAudio, false);
});

test("tick bridging: filler still playing → bridge immediately, stopping filler audio", () => {
  // The caller hears continuous audio: filler covers the whole waiting period
  // and is cut exactly when the RC audio (announcement) takes over. The
  // transfer is never delayed to let playback finish.
  const base = {
    rcCallControlId: RC_CCID,
    phase: "bridging" as const,
    dtmfSentAt: T - BRIDGE_AFTER_DTMF_MS - 1,
    fillerPlaying: true,
  };
  const d = evaluateGatewayTick(state(base), legs({ rc: true }), T) as {
    action: string;
    stopCallerAudio: boolean;
  };
  assert.equal(d.action, "bridge");
  assert.equal(d.stopCallerAudio, true);
  // filler not playing → no audio stop
  const silent = evaluateGatewayTick(state({ ...base, fillerPlaying: false }), legs({ rc: true }), T) as {
    action: string;
    stopCallerAudio: boolean;
  };
  assert.equal(silent.action, "bridge");
  assert.equal(silent.stopCallerAudio, false);
  void BRIDGE_POLL_MS;
});

test("tick: deadline passes with no bridge → fallback (never assistant-dependent)", () => {
  const d = evaluateGatewayTick(
    state({ startedAt: T - HANDOFF_DEADLINE_MS - 1, rcCallControlId: null }),
    legs({ caller: true }),
    T,
  ) as { action: string; caller: string };
  assert.equal(d.action, "fallback");
  assert.equal(d.caller, CALLER_CCID);
});

test("tick: settled state is inert (idempotent alarms)", () => {
  const d = evaluateGatewayTick(state({ settledAt: T - 1, outcome: "bridged", phase: "bridged" }), legs({}), T);
  assert.equal(d.action, "settle");
});

// ── event decisions ──────────────────────────────────────────────────────────

test("event: gateway leg answered → speak the first filler immediately", () => {
  const s = state({ fillerSpoken: 0 });
  const d = handleGatewayEvent(s, "call.answered", true, false, T) as GatewayEventDecision & {
    action: Extract<HandoffAction, { action: "speak" }>;
  };
  assert.equal(d.action.action, "speak");
  assert.equal(d.action.text, FILLER_INITIAL);
  assert.match(d.action.commandId, /^handoff-filler-0-/);
  assert.equal(d.alarmAt, T + 1500);
});

test("event: gateway answered is idempotent when filler already started", () => {
  const s = state({ fillerSpoken: 1, fillerPlaying: true });
  const d = handleGatewayEvent(s, "call.answered", true, false, T);
  assert.equal(d.action, null);
  assert.equal(d.patch.gwAnsweredAt, T);
});

test("event: rc answered → anchor the DTMF on the real answer time", () => {
  const d = handleGatewayEvent(state({ rcCallControlId: RC_CCID, phase: "waiting_rc" }), "call.answered", false, false, T);
  assert.equal(d.action, null);
  assert.equal(d.patch.rcAnsweredAt, T);
  assert.equal(d.patch.phase, "navigating");
  assert.equal(d.alarmAt, T + IVR_DWELL_MS);
});

test("event: filler ended clears the playing flag (alarm reschedules itself)", () => {
  const s = state({ fillerSpoken: 1, fillerPlaying: true });
  const idle = handleGatewayEvent(s, "call.speak.ended", true, true, T);
  assert.equal(idle.patch.fillerPlaying, false);
  assert.equal(idle.patch.fillerLastEndedAt, T);
  assert.equal(idle.alarmAt, null);
  // non-filler speak.ended never changes the state
  const other = handleGatewayEvent(s, "call.speak.ended", true, false, T);
  assert.equal(other.action, null);
  assert.deepEqual(other.patch, {});
});

test("event: caller hangup settles caller_gone and cleans up the rc leg (pre-bridge only)", () => {
  const pre = handleGatewayEvent(
    state({ rcCallControlId: RC_CCID, phase: "bridging", dtmfSentAt: T }),
    "call.hangup",
    true,
    false,
    T,
  ) as GatewayEventDecision & { action: Extract<HandoffAction, { action: "settle" }> };
  assert.equal(pre.action.action, "settle");
  assert.equal(pre.action.outcome, "caller_gone");
  assert.equal(pre.action.hangupRc, RC_CCID);

  const post = handleGatewayEvent(
    state({ rcCallControlId: RC_CCID, phase: "bridged", outcome: "bridged", settledAt: T - 1 }),
    "call.hangup",
    true,
    false,
    T,
  );
  assert.equal(post.action, null);
});

test("event: rc hangup before the bridge → fallback; after the bridge → inert", () => {
  const pre = handleGatewayEvent(
    state({ rcCallControlId: RC_CCID, phase: "navigating" }),
    "call.hangup",
    false,
    false,
    T,
  ) as GatewayEventDecision & { action: Extract<HandoffAction, { action: "fallback" }> };
  assert.equal(pre.action.action, "fallback");
  assert.equal(pre.action.caller, CALLER_CCID);
  assert.equal(pre.action.hangupRc, RC_CCID);

  const post = handleGatewayEvent(
    state({ rcCallControlId: RC_CCID, phase: "bridged", outcome: "bridged", settledAt: T - 1 }),
    "call.hangup",
    false,
    false,
    T,
  );
  assert.equal(post.action, null);
});

test("event: unrelated event types are inert", () => {
  const d = handleGatewayEvent(state(), "call.dtmf.received", true, false, T);
  assert.equal(d.action, null);
  assert.deepEqual(d.patch, {});
});

// ── actor end-to-end (fake storage + fake API) ───────────────────────────────

function fakeStorage() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    async get<T>(k: string) { return map.get(k) as T | undefined; },
    async put<T>(k: string, v: T) { map.set(k, v); },
    async setAlarm(w: number) { alarm = w; },
    async getAlarm() { return alarm; },
    async deleteAlarm() { alarm = null; },
    _map: map,
    _alarm: () => alarm,
  };
}

function makeApi(over: {
  listActiveCalls?: () => Promise<unknown>;
  speak?: () => "ok" | "gone" | "failed";
  dial?: () => "ok" | "failed" | (Partial<Record<"op" | "status" | "error" | "callControlId" | "callLegId" | "callSessionId", unknown>> & { op: "ok" | "failed" });
  dtmf?: () => "ok" | "gone" | "failed";
  bridge?: () => "ok" | "gone" | "failed";
  transfer?: () => "ok" | "gone" | "failed";
} = {}) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const rec = (op: string, args: unknown[]) => { calls.push({ op, args }); return op; };
  const okDial = {
    op: "ok",
    status: 200,
    error: null,
    callControlId: RC_CCID,
    callLegId: "rc-leg",
    callSessionId: "s-rc",
  } as const;
  return {
    calls,
    listActiveCalls: over.listActiveCalls ?? (async () => ({ data: legs({ rc: true, rcAnsweredSecsAgo: 30 }) })),
    speak: async (ccid: string, text: string, voice: string, cmd: string) => { rec("speak", [ccid, text, voice, cmd]); return over.speak?.() ?? "ok"; },
    stopAudio: async (ccid: string) => { rec("stopAudio", [ccid]); return "ok" as const; },
    dialRc: async (cmd: string, callerCcid: string, from?: string, diversion?: string | null) => {
      rec("dial", [cmd, callerCcid, from ?? null, diversion ?? null]);
      const d = over.dial?.();
      if (!d || d === "ok") return okDial;
      if (d === "failed") return { op: "failed", status: 400, error: "10015 bad", callControlId: null, callLegId: null, callSessionId: null };
      return d as unknown as Awaited<ReturnType<HandoffApi["dialRc"]>>;
    },
    sendDtmf: async (ccid: string, cmd: string) => { rec("dtmf", [ccid, cmd]); return over.dtmf?.() ?? "ok"; },
    bridge: async (a: string, b: string) => { rec("bridge", [a, b]); return over.bridge?.() ?? "ok"; },
    transfer: async (ccid: string, cmd: string) => { rec("transfer", [ccid, cmd]); return over.transfer?.() ?? "ok"; },
    hangup: async (ccid: string, cmd: string) => { rec("hangup", [ccid, cmd]); return "ok" as const; },
  };
}

function makeActor(api: ReturnType<typeof makeApi>) {
  const storage = fakeStorage();
  const actor = new DispatchHandoff({ storage } as never, {});
  actor.apiOverride = api as unknown as HandoffApi;
  return { storage, actor, api };
}

async function tick(actor: DispatchHandoff, storage: ReturnType<typeof fakeStorage>) {
  await actor.alarm({} as never);
  const st = await storage.get<HandoffState>("handoff");
  return { st: st as HandoffState, calls: (actor.apiOverride as unknown as ReturnType<typeof makeApi>).calls };
}

function event(actor: DispatchHandoff, type: string, payload: Record<string, unknown>) {
  return actor.notifyEvent(type, payload);
}

test("actor start: dials RC on the gateway connection immediately, captures ids, idempotent", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  const r1 = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r1.started, true);
  const dial = api.calls.find((c) => c.op === "dial");
  assert.ok(dial);
  assert.equal((dial.args as unknown as [string, string])[1], CALLER_CCID);
  const st = await storage.get<HandoffState>("handoff");
  assert.equal(st?.rcCallControlId, RC_CCID);
  assert.equal(st?.phase, "dialing");
  assert.ok((storage._alarm() ?? 0) > 0);
  // second start while pending is a no-op (no duplicate outbound call)
  const r2 = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r2.started, false);
  assert.equal(api.calls.filter((c) => c.op === "dial").length, 1);
});

test("actor start: dial rejected settles immediately with the fallback transfer", async () => {
  const api = makeApi({ dial: () => "failed" });
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r.started, false);
  assert.equal(r.outcome, "fallback_transfer");
  const st = await storage.get<HandoffState>("handoff");
  assert.ok(st?.settledAt, "state must be settled");
  assert.equal(st?.outcome, "fallback_transfer");
  assert.equal(st?.lastError, "dial_failed_400");
  // fallback: filler stopped, caller transferred to the plain IVR; no RC leg
  // was ever created (the dial failed), so there is nothing to hang up.
  assert.ok(api.calls.some((c) => c.op === "stopAudio" && (c.args as unknown as string[])[0] === CALLER_CCID));
  assert.ok(api.calls.some((c) => c.op === "transfer" && (c.args as unknown as string[])[0] === CALLER_CCID));
  assert.equal(api.calls.filter((c) => c.op === "hangup").length, 0);
  assert.equal(storage._alarm(), null);
  // the filler still speaks first (the caller leg is already answered when
  // start() runs), then the fallback stops it and transfers.
  assert.equal(api.calls.filter((c) => c.op === "speak").length, 1);
});

// ── Caller-ID passthrough (Cohen priority 1) ─────────────────────────────────

test("sanitizeCallerNumber: accepts E.164, adds +, rejects junk and templates", () => {
  assert.equal(sanitizeCallerNumber("+14805550123"), "+14805550123");
  assert.equal(sanitizeCallerNumber("14805550123"), "+14805550123");
  assert.equal(sanitizeCallerNumber(" (480) 555-0123 ext."), null);
  assert.equal(sanitizeCallerNumber("{{telnyx_end_user_target}}"), null);
  assert.equal(sanitizeCallerNumber("+15551234567@sip.telnyx.com"), null);
  assert.equal(sanitizeCallerNumber(""), null);
  assert.equal(sanitizeCallerNumber(null), null);
  assert.equal(sanitizeCallerNumber(12345), null);
});

test("callerNumberFromCustomHeaders: extracts X-Caller-Number, ignores others", () => {
  assert.equal(
    callerNumberFromCustomHeaders({
      custom_headers: [
        { name: "X-Other", value: "nope" },
        { name: "X-Caller-Number", value: "+14805550123" },
      ],
    }),
    "+14805550123",
  );
  assert.equal(
    callerNumberFromCustomHeaders({ custom_headers: [{ name: "x-caller-number", value: "14805550123" }] }),
    "+14805550123",
  );
  assert.equal(callerNumberFromCustomHeaders({}), null);
  assert.equal(callerNumberFromCustomHeaders({ custom_headers: "not-an-array" }), null);
  assert.equal(
    callerNumberFromCustomHeaders({ custom_headers: [{ name: "X-Caller-Number", value: "{{unresolved}}" }] }),
    null,
  );
});

test("actor start: with a caller number, dials RC with diversion first", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE, "+14805550123");
  assert.equal(r.started, true);
  const dials = api.calls.filter((c) => c.op === "dial");
  assert.equal(dials.length, 1);
  const [cmd, , from, diversion] = dials[0].args as unknown as [string, string, string, string | null];
  assert.equal(cmd, `handoff-dial-${CALLER_CCID}`);
  assert.equal(from, "+14805550123");
  assert.equal(diversion, HANDOFF_DIVERSION_NUMBER);
  const st = await storage.get<HandoffState>("handoff");
  assert.equal(st?.callerNumber, "+14805550123");
});

test("actor start: diverted dial failure falls back to the fixed id in the same start", async () => {
  let dialCount = 0;
  const api = makeApi({
    dial: () => {
      dialCount += 1;
      return dialCount === 1 ? { op: "failed", status: 403, error: "Unverified origination number D51" } : "ok";
    },
  });
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE, "+14805550123");
  assert.equal(r.started, true);
  const dials = api.calls.filter((c) => c.op === "dial");
  assert.equal(dials.length, 2);
  const [, , from2, diversion2] = dials[1].args as unknown as [string, string, string, string | null];
  assert.equal(from2, HANDOFF_CALLER_ID);
  assert.equal(diversion2, null);
  // a fixed-id dial that succeeds must NOT trigger the plain-IVR fallback
  assert.equal(api.calls.filter((c) => c.op === "transfer").length, 0);
  const st = await storage.get<HandoffState>("handoff");
  assert.equal(st?.settledAt, null);
  assert.equal(st?.rcCallControlId, RC_CCID);
});

test("actor start: both dial attempts fail → single plain-IVR fallback", async () => {
  const api = makeApi({ dial: () => "failed" });
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE, "+14805550123");
  assert.equal(r.started, false);
  assert.equal(r.outcome, "fallback_transfer");
  assert.equal(api.calls.filter((c) => c.op === "dial").length, 2);
  assert.ok(api.calls.some((c) => c.op === "transfer" && (c.args as unknown as string[])[0] === CALLER_CCID));
  const st = await storage.get<HandoffState>("handoff");
  assert.ok(st?.settledAt);
});

test("actor start: no caller number → exactly one dial with the fixed id (legacy path)", async () => {
  const api = makeApi();
  const { actor } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r.started, true);
  const dials = api.calls.filter((c) => c.op === "dial");
  assert.equal(dials.length, 1);
  const [cmd, , from, diversion] = dials[0].args as unknown as [string, string, string, string | null];
  assert.equal(cmd, `handoff-dial-fixed-${CALLER_CCID}`);
  assert.equal(from, HANDOFF_CALLER_ID);
  assert.equal(diversion, null);
});

test("createHandoffApi: diverted dial sends diversion; fixed dial omits it", async () => {
  const captured: Array<{ url: string; init: RequestInit }> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({
        data: { call_control_id: RC_CCID, call_leg_id: "rc-leg", call_session_id: "s-rc" },
      }), { status: 200 });
    }) as typeof fetch;
    const api = createHandoffApi("k");
    await api.dialRc("cmd-d", CALLER_CCID, "+14805550123", HANDOFF_DIVERSION_NUMBER);
    const diverted = JSON.parse(String(captured[0].init.body)) as Record<string, unknown>;
    assert.equal(diverted.from, "+14805550123");
    assert.equal(diverted.diversion, HANDOFF_DIVERSION_NUMBER);
    assert.equal("link_to" in diverted, false);
    await api.dialRc("cmd-f", CALLER_CCID, HANDOFF_CALLER_ID, null);
    const fixed = JSON.parse(String(captured[1].init.body)) as Record<string, unknown>;
    assert.equal(fixed.from, HANDOFF_CALLER_ID);
    assert.equal("diversion" in fixed, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("actor start: filler speaks BEFORE the RC dial, state marked, no double-speak", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r.started, true);
  // speak is the very first Call Control command — the caller hears audio
  // while the RC dial is still in flight.
  const speakIdx = api.calls.findIndex((c) => c.op === "speak");
  const dialIdx = api.calls.findIndex((c) => c.op === "dial");
  assert.ok(speakIdx >= 0);
  assert.ok(dialIdx > speakIdx, `expected speak (idx ${speakIdx}) before dial (idx ${dialIdx})`);
  const [speakCcid, speakText, , cmd] = api.calls[speakIdx].args as unknown as [string, string, string, string];
  assert.equal(speakCcid, CALLER_CCID);
  assert.equal(speakText, FILLER_INITIAL);
  assert.equal(cmd, `handoff-filler-0-${CALLER_CCID}`);
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.fillerSpoken, 1);
  assert.equal(st.fillerPlaying, true);

  // a call.answered on the caller leg (arriving any time after start) must
  // never re-speak: fillerSpoken=1 + fillerPlaying make the event a no-op.
  await event(actor, "call.answered", { call_control_id: CALLER_CCID });
  const st2 = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st2.fillerSpoken, 1);
  assert.equal(api.calls.filter((c) => c.op === "speak").length, 1);
  assert.equal(st2.gwAnsweredAt !== null, true);
});

test("actor start: dial network error is ambiguous — same command_id retried once, no fixed re-dial, no immediate fallback", async () => {
  const api = makeApi({
    dial: () => {
      throw new Error("connection reset");
    },
  });
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE);
  // The first dial may have created an RC leg; re-dialing with a new id would
  // duplicate it. The identical dial is retried once, then the hand-off stays
  // alive with dialStatus "pending" so event adoption can bind a leg that
  // actually exists and the deadline fallback covers the case where none does.
  assert.equal(r.started, true);
  assert.equal(r.outcome, null);
  const dials = api.calls.filter((c) => c.op === "dial");
  assert.equal(dials.length, 2); // identical retry, same command_id
  assert.equal((dials[0].args as unknown as string[])[0], (dials[1].args as unknown as string[])[0]);
  const st = await storage.get<HandoffState>("handoff");
  assert.equal(st?.settledAt, null);
  assert.equal(st?.dialStatus, "pending");
  assert.equal(st?.lastError, "dial_ambiguous_none");
  assert.equal(api.calls.filter((c) => c.op === "transfer").length, 0);
});

// ── Step 5B duplicate-dial regression (Nov 2026 incident) ────────────────────

const ADOPTED_CCID = "v3:dddddddddddddddddddddddddddddddddddddddddd";
const markedClientState = (owner: string) =>
  btoa(JSON.stringify({ purpose: HANDOFF_OUTBOUND_MARKER, gateway: owner }));

test("actor start: stale redelivery for a dead caller leg settles without dialing", async () => {
  // The Nov 25 incident: call.initiated (attempt 3) for a gateway leg that had
  // already ended with hangup_cause "timeout" ~35 s earlier.
  const api = makeApi({ listActiveCalls: async () => ({ data: legs({ caller: false, rc: false }) }) });
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r.started, false);
  assert.equal(r.outcome, STALE_TRANSFER_OUTCOME);
  const st = await storage.get<HandoffState>("handoff");
  assert.ok(st?.settledAt, "state must be settled");
  assert.equal(st?.outcome, STALE_TRANSFER_OUTCOME);
  assert.equal(api.calls.filter((c) => c.op === "dial").length, 0);
  assert.equal(api.calls.filter((c) => c.op === "speak").length, 0);
  assert.equal(api.calls.filter((c) => c.op === "transfer").length, 0);
  assert.equal(api.calls.filter((c) => c.op === "hangup").length, 0);
});

test("actor start: liveness check failing twice fails open and dials", async () => {
  let n = 0;
  const api = makeApi({
    listActiveCalls: async () => {
      n++;
      throw new Error("api down");
    },
  });
  const { actor } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE);
  assert.equal(n, 2);
  assert.equal(r.started, true);
  assert.equal(api.calls.filter((c) => c.op === "dial").length, 1);
});

test("actor start: a settled hand-off is never restarted by a redelivery", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  await storage.put("handoff", state({ settledAt: Date.now() - 1, outcome: "bridged", phase: "bridged" }));
  const r = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r.started, false);
  assert.equal(r.outcome, "bridged");
  assert.equal(api.calls.filter((c) => c.op === "dial").length, 0);
  assert.equal(api.calls.filter((c) => c.op === "speak").length, 0);
});

test("actor start: an expired-but-unsettled hand-off is not restarted either", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  await storage.put("handoff", state({ startedAt: Date.now() - HANDOFF_DEADLINE_MS - 1000 }));
  const r = await actor.start(CALLER_CCID, VOICE);
  assert.equal(r.started, false);
  assert.equal(api.calls.filter((c) => c.op === "dial").length, 0);
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.startedAt, Date.now() - HANDOFF_DEADLINE_MS - 1000, "state untouched");
});

test("actor start: concurrent starts dial exactly once", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  const [a, b] = await Promise.all([
    actor.start(CALLER_CCID, VOICE),
    actor.start(CALLER_CCID, VOICE),
  ]);
  assert.equal([a, b].filter((r) => r.started).length, 1);
  assert.equal(api.calls.filter((c) => c.op === "dial").length, 1);
  assert.equal((await storage.get<HandoffState>("handoff"))?.rcCallControlId, RC_CCID);
});

test("actor start: ambiguous diverted dial (5xx) retries the same command_id and never dials fixed", async () => {
  const api = makeApi({
    dial: () => ({ op: "failed", status: 503, error: "upstream unavailable", callControlId: null, callLegId: null, callSessionId: null }),
  });
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE, "+15712679074");
  assert.equal(r.started, true); // stays alive; deadline fallback covers it
  const dials = api.calls.filter((c) => c.op === "dial");
  assert.equal(dials.length, 2);
  const cmd = (dials[0].args as unknown as string[])[0];
  assert.equal(cmd, (dials[1].args as unknown as string[])[0]); // identical retry
  assert.ok(cmd.startsWith("handoff-dial-") && !cmd.includes("fixed"));
  const st = await storage.get<HandoffState>("handoff");
  assert.equal(st?.settledAt, null);
  assert.equal(st?.dialStatus, "pending");
  assert.equal(st?.lastError, "dial_ambiguous_503");
  assert.equal(api.calls.filter((c) => c.op === "transfer").length, 0);
});

test("actor start: definitive diverted-dial rejection still uses the fixed id, without a same-id retry", async () => {
  let n = 0;
  const api = makeApi({
    dial: () => {
      n++;
      return n === 1
        ? { op: "failed", status: 403, error: "D51 diversion check failed", callControlId: null, callLegId: null, callSessionId: null }
        : "ok";
    },
  });
  const { actor, storage } = makeActor(api);
  const r = await actor.start(CALLER_CCID, VOICE, "+15712679074");
  assert.equal(r.started, true);
  assert.equal(n, 2); // diverted dial (definitive 403) → fixed dial, no extra retry
  const dials = api.calls.filter((c) => c.op === "dial");
  assert.ok((dials[1].args as unknown as string[])[0].includes("fixed"));
  const st = await storage.get<HandoffState>("handoff");
  assert.equal(st?.dialStatus, "dialed");
  assert.equal(st?.rcCallControlId, RC_CCID);
});

test("notifyEvent: an unrecorded marked outbound leg is adopted (dial response lost)", async () => {
  const adoptedLeg: ActiveCallLeg = {
    call_control_id: ADOPTED_CCID,
    call_leg_id: "adopted",
    call_session_id: "s-ad",
    answered_timestamp: Math.floor(Date.now() / 1000) - 30,
  };
  const api = makeApi({
    dial: () => ({ op: "failed", status: 503, error: "upstream unavailable", callControlId: null, callLegId: null, callSessionId: null }),
    listActiveCalls: async () => ({ data: [...legs({ caller: true, rc: false }), adoptedLeg] }),
  });
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  // The dial may still have created a leg; its answered webhook proves it.
  await event(actor, "call.answered", {
    call_control_id: ADOPTED_CCID,
    client_state: markedClientState(CALLER_CCID),
  });
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.rcCallControlId, ADOPTED_CCID);
  assert.equal(st.dialStatus, "dialed");
  assert.equal(st.phase, "navigating");
  assert.ok(st.rcAnsweredAt !== null);
  assert.equal(api.calls.filter((c) => c.op === "hangup").length, 0);
  // The adopted leg's dwell is anchored on the (just-received) answer event;
  // anchoring it past IVR_DWELL_MS lets the next tick issue exactly one DTMF
  // to the adopted leg.
  await storage.put("handoff", { ...st, rcAnsweredAt: Date.now() - IVR_DWELL_MS - 100 });
  await tick(actor, storage);
  const dtmf = api.calls.filter((c) => c.op === "dtmf");
  assert.equal(dtmf.length, 1);
  assert.equal((dtmf[0].args as unknown as string[])[0], ADOPTED_CCID);
});

test("notifyEvent: a second marked outbound leg is suppressed as an orphan", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  await event(actor, "call.initiated", {
    call_control_id: OTHER_CCID,
    client_state: markedClientState(CALLER_CCID),
  });
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.rcCallControlId, RC_CCID, "the originally dialed leg stays bound");
  const hangups = api.calls.filter((c) => c.op === "hangup");
  assert.equal(hangups.length, 1);
  assert.equal((hangups[0].args as unknown as string[])[0], OTHER_CCID);
  assert.equal((hangups[0].args as unknown as string[])[1], `handoff-cleanup-${OTHER_CCID}`);
});

test("pure: isDefinitiveDialRejection classifies status codes", () => {
  assert.equal(isDefinitiveDialRejection(null), false);
  assert.equal(isDefinitiveDialRejection(200), false);
  assert.equal(isDefinitiveDialRejection(400), true);
  assert.equal(isDefinitiveDialRejection(403), true);
  assert.equal(isDefinitiveDialRejection(404), true);
  assert.equal(isDefinitiveDialRejection(408), false);
  assert.equal(isDefinitiveDialRejection(429), false);
  assert.equal(isDefinitiveDialRejection(500), false);
  assert.equal(isDefinitiveDialRejection(503), false);
});

test("pure: decideOutboundLegEvent adopts, suppresses, and ignores", () => {
  const undecided = state(); // rcCallControlId null
  // Not ours: wrong marker / wrong owner → null
  assert.equal(decideOutboundLegEvent(undecided, ADOPTED_CCID, "call.initiated", {}, Date.now()), null);
  assert.equal(
    decideOutboundLegEvent(undecided, ADOPTED_CCID, "call.initiated", {
      client_state: markedClientState("v3:other-owner"),
    }, Date.now()),
    null,
  );
  // Ours, unrecorded → adopt
  const adopted = decideOutboundLegEvent(undecided, ADOPTED_CCID, "call.answered", {
    client_state: markedClientState(CALLER_CCID),
  }, 5_000);
  assert.ok(adopted);
  assert.equal(adopted.patch.rcCallControlId, ADOPTED_CCID);
  assert.equal(adopted.patch.dialStatus, "dialed");
  assert.equal(adopted.patch.rcAnsweredAt, 5_000);
  assert.equal(adopted.action, null);
  assert.equal(adopted.alarmAt, 5_000 + IVR_DWELL_MS);
  // A hangup for an unrecorded leg is never adopted
  assert.equal(
    decideOutboundLegEvent(undecided, ADOPTED_CCID, "call.hangup", {
      client_state: markedClientState(CALLER_CCID),
    }, 5_000),
    null,
  );
  // Ours, already bound to a different leg → suppress
  const bound = state({ rcCallControlId: RC_CCID });
  const suppressed = decideOutboundLegEvent(bound, ADOPTED_CCID, "call.initiated", {
    client_state: markedClientState(CALLER_CCID),
  }, 6_000);
  assert.ok(suppressed);
  assert.deepEqual(suppressed.patch, {});
  assert.deepEqual(suppressed.action, { action: "hangupOrphan", callControlId: ADOPTED_CCID });
  // The bound leg's own events are handled by the isRcLeg path, not here
  assert.equal(
    decideOutboundLegEvent(bound, RC_CCID, "call.answered", {
      client_state: markedClientState(CALLER_CCID),
    }, 6_000),
    null,
  );
});

test("actor: two legitimate simultaneous crew calls each dial exactly once", async () => {
  const crewB = "v3:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  // In production each caller leg gets its own actor instance; run two here,
  // each with its own active-calls listing (both legs alive at once).
  const makeCrewApi = (ccid: string) =>
    makeApi({
      listActiveCalls: async () => ({
        data: [
          { call_control_id: ccid, call_leg_id: `l-${ccid}`, call_session_id: `s-${ccid}`, answered_timestamp: null },
        ],
      }),
    });
  const a = makeActor(makeCrewApi(CALLER_CCID));
  const b = makeActor(makeCrewApi(crewB));
  await Promise.all([a.actor.start(CALLER_CCID, VOICE), b.actor.start(crewB, VOICE)]);
  for (const side of [a, b]) {
    assert.equal(side.api.calls.filter((c) => c.op === "dial").length, 1);
    const st = (await side.storage.get<HandoffState>("handoff"))!;
    assert.equal(st.rcCallControlId, RC_CCID);
    assert.equal(st.settledAt, null);
  }
});

test("webhook (enabled): actor verdict on a stale redelivery never triggers a route fallback", async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const ns = {
      idFromName() {
        return {
          async start() {
            return { started: false, outcome: STALE_TRANSFER_OUTCOME };
          },
          notifyEvent: async () => {},
        };
      },
    };
    const res = await webhook({ data: { event_type: "call.initiated", payload: gwPayload() } }, {
      TOOLS_AUTH_SECRET: SECRET,
      DISPATCH_GATEWAY_ENABLED: "true",
      DISPATCH_HANDOFF: ns,
      VOICE_AGENT: voiceAgentStub().stub,
      TELNYX_API_KEY: "test-key",
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { step: string }).step, "gateway_started");
    // Only the fast-path answer fired — no direct fallback transfer for the
    // dead leg (the actor already settled it as stale).
    assert.ok(seen.every((s) => s.url.includes("/actions/answer")));
    assert.ok(seen.every((s) => !s.url.includes("/actions/transfer")));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("actor race: call.answered before start is dropped, start() still speaks the filler", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  // The exact production race: the answered webhook reaches the actor while
  // start() is still dialing — state is null, the event is inert.
  await event(actor, "call.answered", { call_control_id: CALLER_CCID });
  assert.equal(await storage.get<HandoffState>("handoff"), undefined);
  assert.equal(api.calls.filter((c) => c.op === "speak").length, 0);
  // start() finishes afterwards and speaks the filler itself — no dead air.
  await actor.start(CALLER_CCID, VOICE);
  assert.equal(api.calls.filter((c) => c.op === "speak").length, 1);
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.fillerSpoken, 1);
  assert.equal(st.fillerPlaying, true);
});

test("actor happy path: filler → dwell → exactly one DTMF → bridge → settled bridged", async () => {
  const api = makeApi({ listActiveCalls: async () => ({ data: legs({ rc: true, rcAnsweredSecsAgo: 30 }) }) });
  const { actor, storage } = makeActor(api);

  await actor.start(CALLER_CCID, VOICE);
  // gateway leg answers → first filler spoken immediately
  await event(actor, "call.answered", { call_control_id: CALLER_CCID });
  let st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.fillerSpoken, 1);
  assert.equal(st.fillerPlaying, true);
  assert.ok(api.calls.some((c) => c.op === "speak" && (c.args as unknown as unknown[])[1] === FILLER_INITIAL));

  // rc leg answers → DTMF anchored on the actual answer time
  const answeredAt = Date.now();
  await event(actor, "call.answered", { call_control_id: RC_CCID });
  st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.phase, "navigating");
  assert.ok(Math.abs((st.rcAnsweredAt ?? 0) - answeredAt) < 2000);
  assert.equal(api.calls.filter((c) => c.op === "dtmf").length, 0);

  // dwell elapses → exactly one DTMF, deterministic command id
  await storage.put("handoff", { ...st, rcAnsweredAt: Date.now() - IVR_DWELL_MS - 10 });
  await actor.alarm({} as never);
  st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.phase, "bridging");
  assert.ok(st.dtmfSentAt !== null);
  const dtmfCalls = api.calls.filter((c) => c.op === "dtmf");
  assert.equal(dtmfCalls.length, 1);
  assert.equal((dtmfCalls[0].args as unknown as [string, string])[0], RC_CCID);
  assert.equal((dtmfCalls[0].args as unknown as [string, string])[1], `handoff-dtmf-${RC_CCID}`);

  // filler ends → settle window elapses → bridge (no audio stop needed)
  await event(actor, "call.speak.ended", {
    call_control_id: CALLER_CCID,
    client_state: btoa(JSON.stringify({ purpose: "gateway_filler" })),
  });
  await storage.put("handoff", {
    ...(await storage.get<HandoffState>("handoff")),
    fillerPlaying: false,
    dtmfSentAt: Date.now() - BRIDGE_AFTER_DTMF_MS - 1,
  });
  await actor.alarm({} as never);
  st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.outcome, "bridged");
  assert.ok(st.settledAt !== null);
  assert.equal(st.phase, "bridged");
  assert.ok(api.calls.some((c) => c.op === "bridge" && (c.args as unknown as string[])[0] === CALLER_CCID && (c.args as unknown as string[])[1] === RC_CCID));
  // no stop needed — filler had already ended
  assert.equal(api.calls.filter((c) => c.op === "stopAudio").length, 0);
});

test("actor: filler still playing at bridge time → stop audio, then bridge immediately", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  await storage.put("handoff", state({
    startedAt: Date.now() - 1000,
    phase: "bridging",
    rcCallControlId: RC_CCID,
    dtmfSentAt: Date.now() - BRIDGE_AFTER_DTMF_MS - 1,
    fillerSpoken: 1,
    fillerPlaying: true,
  }));
  await actor.alarm({} as never);
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.outcome, "bridged");
  assert.ok(st.settledAt !== null);
  assert.ok(api.calls.some((c) => c.op === "stopAudio" && (c.args as unknown as string[])[0] === CALLER_CCID));
  assert.ok(api.calls.some((c) => c.op === "bridge"));
});

test("actor: single filler update after a gap (never a third line)", async () => {
  const api = makeApi({ listActiveCalls: async () => ({ data: legs({ rc: true }) }) });
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  await storage.put("handoff", state({
    startedAt: Date.now() - 1000,
    phase: "waiting_rc",
    rcCallControlId: RC_CCID,
    fillerSpoken: 1,
    fillerPlaying: false,
    fillerLastEndedAt: Date.now() - FILLER_UPDATE_GAP_MS - 1,
    gwAnsweredAt: Date.now() - 60_000,
  }));
  const r = await tick(actor, storage);
  assert.ok(r.calls.some((c) => c.op === "speak" && (c.args as unknown as unknown[])[1] === FILLER_UPDATE));
  // second update must never fire
  const callsBefore = r.calls.length;
  await storage.put("handoff", {
    ...(await storage.get<HandoffState>("handoff")),
    fillerSpoken: 2,
    fillerPlaying: false,
    fillerLastEndedAt: Date.now() - FILLER_UPDATE_GAP_MS - 1,
  });
  const r2 = await tick(actor, storage);
  const secondTickCalls = r2.calls.slice(callsBefore);
  assert.ok(!secondTickCalls.some((c) => c.op === "speak"));
});

test("actor: caller hangs up mid-navigation → caller_gone, rc leg cleaned up once", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  await storage.put("handoff", state({
    startedAt: Date.now() - 1000,
    phase: "navigating",
    rcCallControlId: RC_CCID,
    fillerSpoken: 1,
  }));
  await event(actor, "call.hangup", { call_control_id: CALLER_CCID });
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.outcome, "caller_gone");
  assert.ok(st.settledAt !== null);
  const hangups = api.calls.filter((c) => c.op === "hangup");
  assert.equal(hangups.length, 1);
  assert.equal((hangups[0].args as unknown as string[])[0], RC_CCID);
});

test("actor: rc hangs up before the bridge → fallback transfer to the plain IVR", async () => {
  const api = makeApi({ listActiveCalls: async () => ({ data: legs({ caller: true }) }) });
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  await storage.put("handoff", state({
    startedAt: Date.now() - 1000,
    phase: "navigating",
    rcCallControlId: RC_CCID,
    fillerSpoken: 1,
  }));
  await event(actor, "call.hangup", { call_control_id: RC_CCID });
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.outcome, "fallback_transfer");
  assert.ok(api.calls.some((c) => c.op === "transfer" && (c.args as unknown as string[])[0] === CALLER_CCID));
  assert.ok(api.calls.some((c) => c.op === "hangup" && (c.args as unknown as string[])[0] === RC_CCID));
  assert.ok(st.settledAt !== null);
});

test("actor: DTMF failure retries with the same command_id, then falls back at the deadline", async () => {
  const api = makeApi({ dtmf: () => "failed" });
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  await storage.put("handoff", state({
    startedAt: Date.now() - 1000,
    phase: "navigating",
    rcCallControlId: RC_CCID,
    rcAnsweredAt: Date.now() - IVR_DWELL_MS - 1,
    fillerSpoken: 1,
  }));
  const r = await tick(actor, storage);
  assert.equal(r.st.settledAt, null); // still retrying within the deadline
  const dtmfCalls = api.calls.filter((c) => c.op === "dtmf");
  assert.equal(dtmfCalls.length, 1);
  assert.equal((dtmfCalls[0].args as unknown as [string, string])[1], `handoff-dtmf-${RC_CCID}`);
  // force the deadline → graceful fallback
  const st = await storage.get<HandoffState>("handoff");
  await storage.put("handoff", { ...st, startedAt: Date.now() - HANDOFF_DEADLINE_MS - 1 });
  const r2 = await tick(actor, storage);
  assert.equal(r2.st.outcome, "fallback_transfer");
  assert.ok(r2.st.settledAt !== null);
  assert.ok(api.calls.some((c) => c.op === "transfer"));
});

test("actor: bridge reports the rc leg gone → fallback, never a silent caller", async () => {
  const api = makeApi({ bridge: () => "gone" });
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  await storage.put("handoff", state({
    startedAt: Date.now() - 1000,
    phase: "bridging",
    rcCallControlId: RC_CCID,
    dtmfSentAt: Date.now() - BRIDGE_AFTER_DTMF_MS - 1,
    fillerSpoken: 1,
  }));
  const r = await tick(actor, storage);
  assert.equal(r.st.outcome, "rc_lost");
  assert.ok(api.calls.some((c) => c.op === "transfer"));
});

test("actor: events for unknown legs are ignored (no cross-call leakage)", async () => {
  const api = makeApi();
  const { actor, storage } = makeActor(api);
  await actor.start(CALLER_CCID, VOICE);
  // start() itself has already spoken the filler once.
  const baseline = api.calls.filter((c) => c.op === "speak").length;
  await event(actor, "call.answered", { call_control_id: OTHER_CCID });
  const st = (await storage.get<HandoffState>("handoff"))!;
  assert.equal(st.rcAnsweredAt, null);
  assert.equal(api.calls.filter((c) => c.op === "speak").length, baseline);
});

// ── REST wire format (createHandoffApi) ──────────────────────────────────────

test("createHandoffApi: dial body has no link_to, uses the gateway connection + owner marker", async () => {
  const captured: Array<{ url: string; init: RequestInit }> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({
        data: { call_control_id: RC_CCID, call_leg_id: "rc-leg", call_session_id: "s-rc" },
      }), { status: 200 });
    }) as typeof fetch;
    const api = createHandoffApi("k");
    const result = await api.dialRc("cmd-1", CALLER_CCID, HANDOFF_CALLER_ID, null);
    assert.equal(captured[0].url.endsWith("/calls"), true);
    const body = JSON.parse(String(captured[0].init.body)) as Record<string, unknown>;
    assert.equal(body.connection_id, GATEWAY_CONNECTION_ID);
    assert.equal(body.to, IVR_DESTINATION);
    assert.equal(body.from, HANDOFF_CALLER_ID);
    assert.equal("link_to" in body, false);
    const marker = JSON.parse(atob(String(body.client_state))) as Record<string, string>;
    assert.equal(marker.purpose, HANDOFF_OUTBOUND_MARKER);
    assert.equal(marker.gateway, CALLER_CCID);
    assert.equal(result.callControlId, RC_CCID);
    assert.equal(result.callSessionId, "s-rc");
    // error path: sanitized envelope, null ids
    globalThis.fetch = (async () => new Response(JSON.stringify({
      errors: [{ code: "10015", title: "Bad", detail: "x" }],
    }), { status: 400 })) as typeof fetch;
    const bad = await api.dialRc("cmd-2", CALLER_CCID, HANDOFF_CALLER_ID, null);
    assert.equal(bad.op, "failed");
    assert.equal(bad.status, 400);
    assert.equal(bad.error, "10015 Bad x");
    assert.equal(bad.callControlId, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("createHandoffApi: dtmf, bridge, transfer and hangup wire format", async () => {
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const api = createHandoffApi("k");
    await api.sendDtmf(RC_CCID, "cmd-dtmf");
    assert.ok(captured.at(-1)!.url.endsWith(`/calls/${encodeURIComponent(RC_CCID)}/actions/send_dtmf`));
    assert.equal(captured.at(-1)!.body.digits, IVR_OPTION_DIGIT);
    assert.equal(captured.at(-1)!.body.command_id, "cmd-dtmf");
    await api.bridge(CALLER_CCID, RC_CCID);
    assert.ok(captured.at(-1)!.url.includes(`${encodeURIComponent(CALLER_CCID)}/actions/bridge`));
    assert.equal(captured.at(-1)!.body.call_control_id, RC_CCID);
    assert.equal(captured.at(-1)!.body.prevent_double_bridge, true);
    await api.transfer(CALLER_CCID, "cmd-t");
    assert.ok(captured.at(-1)!.url.includes(`${encodeURIComponent(CALLER_CCID)}/actions/transfer`));
    assert.equal(captured.at(-1)!.body.to, IVR_DESTINATION);
    await api.stopAudio(CALLER_CCID);
    assert.ok(captured.at(-1)!.url.includes("/actions/playback_stop"));
    await api.speak(CALLER_CCID, FILLER_INITIAL, VOICE, "cmd-s");
    const marker = JSON.parse(atob(String(captured.at(-1)!.body.client_state))) as Record<string, string>;
    assert.equal(marker.purpose, "gateway_filler");
    assert.equal(marker.gateway, CALLER_CCID);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("sanitizeDialError: keeps codes, scrubs credential-shaped tokens", () => {
  const envelope = JSON.stringify({
    errors: [{ code: "10015", title: "Invalid Parameter", detail: "link_to must reference an active call" }],
  });
  assert.equal(sanitizeDialError(envelope), "10015 Invalid Parameter link_to must reference an active call");
  const hostile = "raw Bearer sk-secretvalue12345 KEYliveabcdefgh123456 and sk-deadbeefdeadbeef";
  assert.ok(!sanitizeDialError(hostile).includes("secretvalue12345"));
});

// ── /tools/dispatch-handoff route is permanently inert ───────────────────────

function post(path: string, body: unknown, env: Record<string, unknown>, withAuth = true): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (withAuth) headers.Authorization = `Bearer ${SECRET}`;
  const req = new Request(`https://fn.test${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return routeRequest(req, env as never);
}

const baseEnv = () => ({ TOOLS_AUTH_SECRET: SECRET } as Record<string, unknown>);

test("route: rejects without credentials (fail closed)", async () => {
  const res = await post("/tools/dispatch-handoff", { callControlId: CALLER_CCID }, baseEnv(), false);
  assert.equal(res.status, 401);
});

test("route: permanently inert — 200 disabled even with the flag on, actor never touched", async () => {
  const ns = {
    idFromName() {
      throw new Error("the tool route must never touch the actor");
    },
  };
  for (const flag of ["true", "false", undefined]) {
    const env = { ...baseEnv(), DISPATCH_HANDOFF: ns, DISPATCH_HANDOFF_ENABLED: flag, DISPATCH_GATEWAY_ENABLED: flag };
    const res = await post("/tools/dispatch-handoff", { callControlId: CALLER_CCID }, env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { automation: string; status: string };
    assert.equal(body.status, "accepted");
    assert.equal(body.automation, "disabled");
  }
});

// ── webhook routing (feature-gated) ──────────────────────────────────────────

function stubGatewayNs() {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  return {
    calls,
    ns: {
      idFromName(name: string) {
        return {
          async start(callerCallControlId: string, ttsVoice: string) {
            calls.push({ op: "start", args: [name, callerCallControlId, ttsVoice] });
            return { started: true, outcome: null };
          },
          async notifyEvent(eventType: string, payload: Record<string, unknown>) {
            calls.push({ op: "notifyEvent", args: [name, eventType, payload] });
          },
        };
      },
    },
  };
}

function voiceAgentStub() {
  const ops: string[] = [];
  const stub = {
    idFromName(name: string) {
      void name;
      return {
        async getDebugState() {
          return { state: { phase: "idle" }, messageCount: 0, lastMessage: null };
        },
        recordStart: async () => { ops.push("recordStart"); },
        recordEvent: async () => { ops.push("recordEvent"); },
        setPhase: async () => { ops.push("setPhase"); },
        finishCall: async () => { ops.push("finishCall"); },
        appendUser: async () => { ops.push("appendUser"); },
        respond: async () => "ok",
        respondStart: async () => ({ kind: "ready" as const, reply: "", final: Promise.resolve("") }),
        bumpTurn: async () => 1,
        noteAck: async () => { ops.push("noteAck"); },
        setCallerHolding: async () => { ops.push("setCallerHolding"); },
        isOwnSpeech: async () => false,
        markSpeakRetried: async () => true,
        markTranscriptionStarted: async () => true,
      };
    },
  };
  return { ops, stub };
}

function webhook(body: unknown, env: Record<string, unknown>): Promise<Response> {
  const req = new Request("https://fn.test/webhooks/voice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return routeRequest(req, env as never);
}

function gwPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { call_control_id: CALLER_CCID, to: `+14805367303@${GATEWAY_SIP_HOST}`, ...over };
}

test("webhook (enabled): gateway initiated answers first, then starts the gateway actor", async () => {
  const gw = stubGatewayNs();
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const res = await webhook({ data: { event_type: "call.initiated", payload: gwPayload() } }, {
      TOOLS_AUTH_SECRET: SECRET,
      DISPATCH_GATEWAY_ENABLED: "true",
      DISPATCH_HANDOFF: gw.ns,
      VOICE_AGENT: voiceAgentStub().stub,
      TTS_VOICE: VOICE,
      TELNYX_API_KEY: "test-key",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { step: string };
    assert.equal(body.step, "gateway_started");
    assert.ok(seen.some((s) => s.url.includes("/actions/answer")), "fast-path answer must be issued");
    assert.equal(gw.calls.length, 1);
    assert.equal(gw.calls[0].op, "start");
    assert.equal(gw.calls[0].args[1], CALLER_CCID);
    assert.equal(gw.calls[0].args[2], VOICE);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("webhook (enabled): RC-leg events with the owner marker forward to the actor", async () => {
  const gw = stubGatewayNs();
  const cs = btoa(JSON.stringify({ purpose: HANDOFF_OUTBOUND_MARKER, gateway: CALLER_CCID }));
  const res = await webhook({
    data: { event_type: "call.answered", payload: { call_control_id: RC_CCID, client_state: cs } },
  }, {
    TOOLS_AUTH_SECRET: SECRET,
    DISPATCH_GATEWAY_ENABLED: "true",
    DISPATCH_HANDOFF: gw.ns,
    VOICE_AGENT: voiceAgentStub().stub,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { step: string };
  assert.equal(body.step, "gateway_rc_event");
  assert.equal(gw.calls.length, 1);
  assert.equal(gw.calls[0].op, "notifyEvent");
  assert.equal(gw.calls[0].args[0], `handoff-${CALLER_CCID}`);
  assert.equal(gw.calls[0].args[1], "call.answered");
});

test("webhook (enabled): legacy marked legs without an owner stay ignored", async () => {
  const gw = stubGatewayNs();
  const cs = btoa(JSON.stringify({ purpose: HANDOFF_OUTBOUND_MARKER }));
  const res = await webhook({
    data: { event_type: "call.answered", payload: { call_control_id: RC_CCID, client_state: cs } },
  }, {
    TOOLS_AUTH_SECRET: SECRET,
    DISPATCH_GATEWAY_ENABLED: "true",
    DISPATCH_HANDOFF: gw.ns,
    VOICE_AGENT: voiceAgentStub().stub,
  });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { step: string }).step, "ignored_outbound_leg");
  assert.equal(gw.calls.length, 0);
});

test("webhook (enabled): gateway events never reach the regular agent flow", async () => {
  const gw = stubGatewayNs();
  const voice = voiceAgentStub();
  for (const eventType of ["call.answered", "call.speak.ended", "call.hangup"]) {
    const res = await webhook({ data: { event_type: eventType, payload: gwPayload() } }, {
      TOOLS_AUTH_SECRET: SECRET,
      DISPATCH_GATEWAY_ENABLED: "true",
      DISPATCH_HANDOFF: gw.ns,
      VOICE_AGENT: voice.stub,
      TELNYX: { calls: { actions: {} } },
    });
    assert.equal(res.status, 200);
  }
  assert.equal(gw.calls.length, 3);
  assert.equal(voice.ops.length, 0, "the regular agent must never record or greet gateway calls");
});

test("webhook (enabled): no actor bound → direct fallback transfer to the plain IVR", async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const res = await webhook({ data: { event_type: "call.initiated", payload: gwPayload() } }, {
      TOOLS_AUTH_SECRET: SECRET,
      DISPATCH_GATEWAY_ENABLED: "true",
      TELNYX_API_KEY: "test-key",
      TELNYX: { calls: { actions: {} } },
      VOICE_AGENT: { idFromName: () => ({ getDebugState: async () => ({ state: {}, messageCount: 0, lastMessage: null }) }) },
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { step: string }).step, "gateway_fallback_transfer");
    assert.ok(seen.some((s) => s.url.includes("/actions/answer")));
    assert.ok(seen.some((s) => s.url.includes("/actions/transfer") && s.body.to === IVR_DESTINATION));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("webhook (disabled): gateway calls fall through to the regular agent flow", async () => {
  const gw = stubGatewayNs();
  const voice = voiceAgentStub();
  const telnyx = {
    calls: {
      actions: {
        answer: async () => ({}),
        hangup: async () => ({}),
        speak: async () => ({}),
        stopPlayback: async () => ({}),
        startTranscription: async () => ({}),
        stopTranscription: async () => ({}),
      },
    },
  };
  const res = await webhook({ data: { event_type: "call.initiated", payload: gwPayload() } }, {
    TOOLS_AUTH_SECRET: SECRET,
    DISPATCH_HANDOFF: gw.ns,
    VOICE_AGENT: voice.stub,
    TELNYX: telnyx,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { step: string };
  assert.equal(body.step, "answering");
  assert.equal(gw.calls.length, 0, "the gateway actor must not run while the flag is off");
  assert.equal(voice.ops.filter((o) => o === "recordStart").length, 1, "the agent records the call as usual");
});
