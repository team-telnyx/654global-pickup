// DispatchHandoff — Phase B private IVR gateway (feature-gated; DISABLED by
// DISPATCH_GATEWAY_ENABLED unless explicitly set to "true").
//
// The live assistant's native Transfer Tool sends the caller to the gateway
// SIP URI (sip:dispatch@654global-dispatch.sip.telnyx.com) on Call Control
// connection 3092480375012722235. This actor then:
//
//   1. Fast-path: the webhook handler ANSWERS the gateway call before this
//      actor is started (latency-critical; see routes.ts).
//   2. start(): dials RingCentral (+1 850 574 2312) on the same gateway
//      connection WITHOUT link_to — the RC IVR audio stays on the RC leg and
//      never reaches the caller. When the assistant's transfer carried the
//      caller's number (X-Caller-Number header, DISPATCH_HANDOFF_CALLER_PASSTHRU),
//      the dial presents the crew member's verified number to the dispatcher
//      (Telnyx diversion check), falling back to the fixed HANDOFF_CALLER_ID
//      on any dial failure. The dial response's call identifiers are captured
//      (rcCallControlId) so the actor owns the leg beyond doubt.
//   3. On the caller leg answering, speaks the filler line. Filler is stamped
//      with a client_state marker so its call.speak.ended is recognized and
//      never triggers the agent. The filler is sized to cover the whole
//      waiting period (dial + DTMF dwell + bridge delay) and is stopped
//      exactly at the bridge, so the caller hears continuous audio until the
//      RC leg's own audio takes over.
//   4. When the RC leg answers, waits IVR_DWELL_MS (9.5 s — the value proven
//      in the Option C experiments) anchored on the RC leg's ACTUAL answer
//      time, then sends exactly ONE DTMF "2" (storage marker + deterministic
//      command_id make re-fire impossible).
//   5. BRIDGE_AFTER_DTMF_MS (2.5 s) after the DTMF — once the IVR has routed
//      to Live Dispatch — bridges the caller leg to the RC leg, stopping
//      filler audio at that moment. The caller then joins the RC call while
//      the dispatch queue's RingCentral announcement is still playing, and
//      hears that announcement before the dispatcher picks up.
//
// Fallback (never assistant-dependent): on dial failure, RC hangup before the
// bridge, or the overall deadline, the caller is Call-Control-transferred
// straight to +1 850 574 2312 — the regular IVR where a human presses 2. The
// actor also cleans up the RC leg when the caller hangs up (no orphans).
//
// Timing-verification limits (documented, by design):
//   • A 2xx send_dtmf means the command was ACCEPTED, not that the IVR routed
//     to Live Dispatch — that is never claimed anywhere.
//   • The bridge is time-based: no webhook confirms a dispatch agent picked
//     up. BRIDGE_AFTER_DTMF_MS is a bounded, tunable bridge delay.
//   • `is_alive` in dial responses is NOT treated as a liveness signal.
//
// Duplicate-dial protection (Step 5B fix, Nov 2026): a redelivered
// call.initiated for an already-dead gateway leg must never produce a second
// RC outbound call. Guards, in order: a liveness gate in start() settles a
// dead caller leg as stale_transfer_delivery (no speak, no dial, no
// fallback); every dial is covered by a durable dialStatus marker written
// before the dial; ambiguous dial responses (network error / timeout / 5xx /
// 429) are retried only with the SAME command_id — never a fresh dial; and
// unknown marked outbound legs are adopted (or suppressed as orphans) in
// notifyEvent.

import { StatefulActor, type ActorContext, type AlarmInfo } from "@telnyx/edge-runtime";
import {
  IVR_DESTINATION,
  IVR_DWELL_MS,
  IVR_OPTION_DIGIT,
  parseActiveCalls,
  resolveApiKey,
  type ActiveCallLeg,
  type SecretsLike,
} from "./ivr-scheduler.ts";

const TELNYX_REST_BASE = "https://api.telnyx.com/v2";

// ── Gateway identity ─────────────────────────────────────────────────────────

/** SIP host of the gateway Call Control application (matches payload.to). */
export const GATEWAY_SIP_HOST = "654global-dispatch.sip.telnyx.com";
/** Gateway connection: both the inbound caller leg and the RC dial run here. */
export const GATEWAY_CONNECTION_ID = "3092480375012722235";
/** Caller id presented to RingCentral on the private RC leg. */
export const HANDOFF_CALLER_ID = "+14805367303";
/**
 * Diversion value for verified caller-ID passthrough: the number the crew
 * member dialed (the assistant connection's phone number, +14805367303).
 * Telnyx's `diversion` dial parameter verifies that an ACTIVE inbound call
 * exists with this `to` and the dial's `from`; only then is `from` accepted
 * as the caller id (anti-spoofing; otherwise the dial fails with 403 D51 and
 * the actor retries with the fixed HANDOFF_CALLER_ID).
 */
export const HANDOFF_DIVERSION_NUMBER = "+14805367303";
/** Dial timeout for the RC leg. */
export const IVR_DIAL_TIMEOUT_SECS = 30;

/**
 * client_state marker carried by outbound legs dialed by the gateway (the RC
 * IVR leg). Also the legacy marker for the old pre-bridge handoff, which the
 * webhook handler still ignores.
 */
export const HANDOFF_OUTBOUND_MARKER = "handoff_outbound";
/** client_state marker stamped on filler speak commands (gateway caller leg). */
export const GATEWAY_FILLER_MARKER = "gateway_filler";
/**
 * Outcome recorded when start() detects a redelivered call.initiated for a
 * caller leg that has already hung up (e.g. a webhook delivered tens of
 * seconds after a transfer timeout). The hand-off is settled without dialing
 * the RC leg, and the webhook route deliberately takes no further action.
 */
export const STALE_TRANSFER_OUTCOME = "stale_transfer_delivery";

// ── Caller experience constants ──────────────────────────────────────────────

/** Initial filler line (spoken once, after the assistant's hand-off line). */
export const FILLER_INITIAL =
  "Thank you for calling 654Global. We specialize in ground transportation for airline crews, " +
  "helping coordinate airport pickups and transfers. We're always here when you need us, making " +
  "sure your journey is smooth and stress-free. Please stay on the line while we connect you " +
  "with our live dispatch team.";
/** Single gentle update if navigation runs long. Never repeated after that. */
export const FILLER_UPDATE = "Still connecting you, thank you for holding.";
/** Quiet gap after the first filler ends before the (single) update is spoken. */
export const FILLER_UPDATE_GAP_MS = 8_000;
/**
 * Delay after the DTMF before bridging. Short enough that the caller joins the
 * RC call while the dispatch queue's RingCentral announcement is still playing,
 * long enough that the IVR has processed the digit and routed to Live Dispatch.
 * (The DTMF timing itself — IVR_DWELL_MS anchored on the RC answer — is
 * unchanged.)
 */
export const BRIDGE_AFTER_DTMF_MS = 2_500;
/** Hard stop: after this long past start, fall back (transfer to the IVR). */
export const HANDOFF_DEADLINE_MS = 120_000;
/** Poll cadence while waiting on events/alarms. */
export const POLL_INTERVAL_MS = 3_000;
/** Fast poll cadence right after start / while ringing / filler pending. */
export const SOON_POLL_MS = 1_500;
/** Poll cadence while waiting for filler audio to end before bridging. */
export const BRIDGE_POLL_MS = 1_000;
/** Consecutive polls with a leg missing before it is treated as gone. */
export const LEG_MISSING_POLLS = 3;

// ── Persistent state for one gateway hand-off ────────────────────────────────

export interface HandoffState {
  /** The gateway inbound leg (the caller, post-transfer). */
  callerCallControlId: string;
  ttsVoice: string;
  startedAt: number;
  settledAt: number | null;
  /**
   * bridged | fallback_transfer | fallback_transfer_failed | caller_gone |
   * rc_lost | error
   */
  outcome: string | null;
  phase: "dialing" | "waiting_rc" | "navigating" | "bridging" | "bridged";
  /**
   * Original crew member's number for verified caller-ID passthrough (from
   * the transfer's X-Caller-Number header), or null to use the fixed
   * HANDOFF_CALLER_ID. Never logged; used only in the dial body.
   */
  callerNumber: string | null;
  rcCallControlId: string | null;
  /** RC leg answer time in epoch ms (event-arrival or active-calls adoption). */
  rcAnsweredAt: number | null;
  /** Caller (gateway) leg answer time in epoch ms. */
  gwAnsweredAt: number | null;
  dtmfSentAt: number | null;
  fillerSpoken: number;
  fillerPlaying: boolean;
  fillerLastIssuedAt: number | null;
  fillerLastEndedAt: number | null;
  rcMissingPolls: number;
  callerMissingPolls: number;
  polls: number;
  fallbackTries: number;
  lastError: string | null;
  /**
   * Outbound-dial lifecycle, written before the dial is issued and updated
   * after its response: "pending" (a dial may be in flight or its outcome is
   * unknown — an RC leg may exist that the actor has not recorded), "dialed"
   * (a dial response was received or an RC leg was adopted), "failed" (a
   * definitive rejection confirmed no leg was created), or null (before any
   * dial attempt).
   */
  dialStatus: "pending" | "dialed" | "failed" | null;
}

export type HandoffAction =
  | { action: "retry"; delayMs: number; patch?: Partial<HandoffState> }
  | { action: "speak"; text: string; commandId: string; patch?: Partial<HandoffState> }
  | { action: "dtmf"; callControlId: string; commandId: string; patch?: Partial<HandoffState> }
  | { action: "bridge"; caller: string; rc: string; stopCallerAudio: boolean; patch?: Partial<HandoffState> }
  | { action: "fallback"; caller: string; hangupRc: string | null; patch?: Partial<HandoffState> }
  | { action: "hangupOrphan"; callControlId: string; patch?: Partial<HandoffState> }
  | { action: "settle"; outcome: string; hangupRc: string | null; patch?: Partial<HandoffState> };

// ── Pure decision logic (unit-tested directly) ───────────────────────────────

/**
 * Normalize a caller-id passthrough candidate to E.164, or null when it is
 * not a plausible phone number. Deliberately strict: anything that is not
 * `+`-prefixed digits (8–15 digits, no leading zero) is rejected so an
 * unresolved template literal (`{{telnyx_end_user_target}}`) or a SIP URI
 * never reaches the dial.
 */
export function sanitizeCallerNumber(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // Strip only display formatting; any other characters (e.g. "ext.", SIP
  // URI fragments, unresolved template braces) cause rejection.
  const cleaned = raw.replace(/[\s().-]/g, "");
  if (!/^\+?[1-9]\d{7,14}$/.test(cleaned)) return null;
  return cleaned.startsWith("+") ? cleaned : `+${cleaned}`;
}

/**
 * Caller number carried by the assistant's transfer command through custom
 * SIP headers (X-Caller-Number, set from the system variable
 * {{telnyx_end_user_target}}). Telnyx propagates custom X-headers into the
 * `custom_headers` array of the gateway's call.initiated webhook (X-Telnyx*
 * is reserved and stripped). Returns the sanitized E.164 or null.
 */
export function callerNumberFromCustomHeaders(payload: Record<string, unknown>): string | null {
  const headers = payload.custom_headers;
  if (!Array.isArray(headers)) return null;
  for (const header of headers) {
    if (typeof header !== "object" || header === null) continue;
    const name = (header as { name?: unknown }).name;
    if (typeof name !== "string" || name.toLowerCase() !== "x-caller-number") continue;
    return sanitizeCallerNumber((header as { value?: unknown }).value);
  }
  return null;
}

/** Locate the caller and RC legs for the current state. */
export function findGatewayLegs(
  state: HandoffState,
  legs: ActiveCallLeg[],
): { caller: ActiveCallLeg | null; rc: ActiveCallLeg | null } {
  const caller = legs.find((l) => l.call_control_id === state.callerCallControlId) ?? null;
  const rc = state.rcCallControlId
    ? legs.find((l) => l.call_control_id === state.rcCallControlId) ?? null
    : null;
  return { caller, rc };
}

/** Filler text due at this instant, if any (never duplicates a line). */
export function fillerDue(state: HandoffState, now: number): string | null {
  if (state.fillerPlaying) return null;
  if (state.fillerSpoken === 0) {
    return state.gwAnsweredAt !== null && now >= state.gwAnsweredAt ? FILLER_INITIAL : null;
  }
  if (state.fillerSpoken === 1) {
    const anchor = state.fillerLastEndedAt ?? state.fillerLastIssuedAt ?? 0;
    return anchor > 0 && now - anchor >= FILLER_UPDATE_GAP_MS ? FILLER_UPDATE : null;
  }
  return null;
}

/** Decide the bridge step once DTMF has been sent. */
function bridgingDecision(state: HandoffState, now: number): HandoffAction {
  const sinceDtmf = now - (state.dtmfSentAt ?? now);
  if (sinceDtmf < BRIDGE_AFTER_DTMF_MS) {
    return {
      action: "retry",
      delayMs: Math.min(BRIDGE_AFTER_DTMF_MS - sinceDtmf, BRIDGE_POLL_MS + 250),
    };
  }
  // Bridge immediately: filler audio (if still playing) is stopped exactly at
  // the bridge — never delayed to finish playback, never overlapping the RC
  // audio. The caller's first post-filler audio is the RC leg itself.
  return {
    action: "bridge",
    caller: state.callerCallControlId,
    rc: state.rcCallControlId ?? "",
    stopCallerAudio: state.fillerPlaying,
  };
}

/**
 * Decide what one alarm tick should do, given the live leg snapshot.
 * Pure: no network, no storage — the actor shell applies the decision.
 */
export function evaluateGatewayTick(
  state: HandoffState,
  legs: ActiveCallLeg[],
  now: number,
): HandoffAction {
  if (state.settledAt !== null) {
    return { action: "settle", outcome: state.outcome ?? "bridged", hangupRc: null };
  }
  const { caller, rc } = findGatewayLegs(state, legs);
  const rcMissing = state.rcCallControlId !== null && rc === null;
  const rcMissingPolls = rcMissing ? state.rcMissingPolls + 1 : 0;
  const callerMissingPolls = caller === null ? state.callerMissingPolls + 1 : 0;
  const base: Partial<HandoffState> = { rcMissingPolls, callerMissingPolls };

  // 1. Caller-facing filler audio first — it is the only thing they hear.
  const filler = fillerDue(state, now);
  if (filler) {
    return {
      action: "speak",
      text: filler,
      commandId: `handoff-filler-${state.fillerSpoken}-${state.callerCallControlId}`,
      patch: { ...base, fillerLastIssuedAt: now },
    };
  }

  // 2. Overall deadline: anything unresolved falls back to the plain IVR.
  if (now - state.startedAt >= HANDOFF_DEADLINE_MS) {
    return {
      action: "fallback",
      caller: state.callerCallControlId,
      hangupRc: state.rcCallControlId,
      patch: base,
    };
  }

  // 3. Caller liveness (a vanished caller leg ends everything, no orphans).
  if (callerMissingPolls >= LEG_MISSING_POLLS) {
    return {
      action: "settle",
      outcome: "caller_gone",
      hangupRc: state.rcCallControlId,
      patch: base,
    };
  }

  // 4. Phase logic.
  if (state.phase === "dialing") {
    if (state.rcCallControlId === null) {
      // Dial response not (yet) captured: keep polling until the deadline.
      return { action: "retry", delayMs: SOON_POLL_MS, patch: base };
    }
    return { action: "retry", delayMs: SOON_POLL_MS, patch: { ...base, phase: "waiting_rc" } };
  }

  if (state.phase === "waiting_rc" || state.phase === "navigating") {
    if (rc === null) {
      if (rcMissingPolls >= LEG_MISSING_POLLS) {
        return {
          action: "fallback",
          caller: state.callerCallControlId,
          hangupRc: state.rcCallControlId,
          patch: base,
        };
      }
      return { action: "retry", delayMs: SOON_POLL_MS, patch: base };
    }
    const patches: Partial<HandoffState> = { ...base };
    if (caller && state.gwAnsweredAt === null && caller.answered_timestamp !== null) {
      patches.gwAnsweredAt = caller.answered_timestamp * 1000;
    }
    if (state.rcAnsweredAt === null && rc.answered_timestamp !== null) {
      patches.rcAnsweredAt = rc.answered_timestamp * 1000;
      patches.phase = "navigating";
    }
    const answeredAt = patches.rcAnsweredAt ?? state.rcAnsweredAt;
    if (answeredAt === null) {
      // Still ringing (or the answer event has not landed yet).
      return { action: "retry", delayMs: SOON_POLL_MS, patch: patches };
    }
    const elapsed = now - answeredAt;
    if (elapsed < IVR_DWELL_MS) {
      return {
        action: "retry",
        delayMs: Math.max(250, IVR_DWELL_MS - elapsed),
        patch: patches,
      };
    }
    if (state.dtmfSentAt === null) {
      return {
        action: "dtmf",
        callControlId: state.rcCallControlId ?? rc.call_control_id,
        commandId: `handoff-dtmf-${state.rcCallControlId ?? rc.call_control_id}`,
        patch: patches,
      };
    }
    // DTMF already issued (event path raced ahead) — go straight to bridging.
    return bridgingDecision({ ...state, ...patches }, now);
  }

  if (state.phase === "bridging") {
    if (rc === null) {
      if (rcMissingPolls >= LEG_MISSING_POLLS) {
        return {
          action: "fallback",
          caller: state.callerCallControlId,
          hangupRc: state.rcCallControlId,
          patch: base,
        };
      }
      return { action: "retry", delayMs: SOON_POLL_MS, patch: base };
    }
    return bridgingDecision(state, now);
  }

  // phase === "bridged": the settle already recorded the outcome.
  return { action: "settle", outcome: state.outcome ?? "bridged", hangupRc: null };
}

// ── Event decisions (webhook-driven, one pure reducer) ───────────────────────

export interface GatewayEventDecision {
  patch: Partial<HandoffState>;
  action: HandoffAction | null;
  /** Earlier-alarm scheduling hint (only ever moves an alarm earlier). */
  alarmAt: number | null;
}

/**
 * Reduce one gateway-leg or RC-leg webhook event into a decision.
 * Pure: no network, no storage — the actor shell applies it.
 */
export function handleGatewayEvent(
  state: HandoffState,
  eventType: string,
  isCallerLeg: boolean,
  fillerEnded: boolean,
  now: number,
): GatewayEventDecision {
  if (state.settledAt !== null) {
    return { patch: {}, action: null, alarmAt: null };
  }

  if (eventType === "call.hangup") {
    if (isCallerLeg) {
      return {
        patch: {},
        action: {
          action: "settle",
          outcome: "caller_gone",
          // Bridged legs are torn down together platform-side; only clean up
          // an RC leg that is still ours.
          hangupRc: state.phase === "bridged" ? null : state.rcCallControlId,
        },
        alarmAt: null,
      };
    }
    // RC hung up before the bridge: fall back to the plain IVR.
    if (state.phase === "bridged") {
      return { patch: {}, action: null, alarmAt: null };
    }
    return {
      patch: {},
      action: {
        action: "fallback",
        caller: state.callerCallControlId,
        hangupRc: state.rcCallControlId,
      },
      alarmAt: null,
    };
  }

  if (eventType === "call.answered") {
    if (isCallerLeg) {
      if (state.fillerSpoken > 0 || state.fillerPlaying) {
        return { patch: { gwAnsweredAt: now }, action: null, alarmAt: null };
      }
      return {
        patch: { gwAnsweredAt: now },
        action: {
          action: "speak",
          text: FILLER_INITIAL,
          commandId: `handoff-filler-0-${state.callerCallControlId}`,
        },
        alarmAt: now + SOON_POLL_MS,
      };
    }
    // RC leg answered: anchor the DTMF on the actual answer time.
    const patch: Partial<HandoffState> = { rcAnsweredAt: now, phase: "navigating" };
    return { patch, action: null, alarmAt: now + IVR_DWELL_MS };
  }

  if (eventType === "call.speak.ended" && fillerEnded && isCallerLeg) {
    // Filler audio done; the pending alarm (bridge delay or poll) re-evaluates
    // on its own schedule.
    return { patch: { fillerPlaying: false, fillerLastEndedAt: now }, action: null, alarmAt: null };
  }

  return { patch: {}, action: null, alarmAt: null };
}

/**
 * True when a dial rejection is DEFINITIVE: the platform processed the
 * request and refused it, so no leg exists and a different dial (e.g. the
 * fixed caller id) may safely be attempted. 408/429 and transport-level
 * failures are excluded — those are ambiguous (the dial may have gone
 * through) and must be retried with the same command_id only.
 */
export function isDefinitiveDialRejection(status: number | null): boolean {
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Decide what to do with a webhook event for a leg the actor has not (or no
 * longer) recorded, when the leg carries the gateway outbound marker with
 * this actor as owner. Two cases:
 *   • rcCallControlId is unset → adopt the leg (a dial response was lost, or
 *     an event raced ahead of it): bind its id, and on call.answered anchor
 *     the DTMF dwell on the real answer time.
 *   • a different RC leg is already bound → the newcomer is an orphan
 *     duplicate dial: hang it up before it reaches a dispatcher.
 * Returns null when the leg is not ours to manage.
 */
export function decideOutboundLegEvent(
  state: HandoffState,
  callControlId: string,
  eventType: string,
  payload: Record<string, unknown>,
  now: number,
): GatewayEventDecision | null {
  if (!callControlId || state.rcCallControlId === callControlId) return null;
  const decoded = decodeClientState(payload.client_state);
  if (decoded.purpose !== HANDOFF_OUTBOUND_MARKER) return null;
  if (decoded.gateway !== state.callerCallControlId) return null;
  if (eventType === "call.hangup") return null; // leg is over; nothing to adopt or suppress
  if (state.rcCallControlId === null) {
    const patch: Partial<HandoffState> = { rcCallControlId: callControlId, dialStatus: "dialed" };
    if (eventType === "call.answered") {
      patch.rcAnsweredAt = now;
      patch.phase = "navigating";
      return { patch, action: null, alarmAt: now + IVR_DWELL_MS };
    }
    return { patch, action: null, alarmAt: now + SOON_POLL_MS };
  }
  return { patch: {}, action: { action: "hangupOrphan", callControlId }, alarmAt: null };
}

// ── The actor shell (thin: network + storage around the pure logic) ──────────

export type HandoffOp = "ok" | "gone" | "failed";

/** Dial attempt outcome: op plus the platform's response for diagnostics. */
export interface DialResult {
  op: HandoffOp;
  /** HTTP status from the dial request, null when the request never got a response. */
  status: number | null;
  /** Sanitized error detail (codes/titles/short text) — never contains secrets. */
  error: string | null;
  /** Captured identifiers from a successful dial response. */
  callControlId: string | null;
  callLegId: string | null;
  callSessionId: string | null;
}

const DIAL_NONE: DialResult = {
  op: "failed",
  status: null,
  error: null,
  callControlId: null,
  callLegId: null,
  callSessionId: null,
};

/**
 * Reduce a dial response to safe diagnostic text. Only the error envelope's
 * code/title/detail are kept; any credential-shaped token is scrubbed as
 * defense in depth, and the result is capped in length.
 */
export function sanitizeDialError(raw: string): string {
  let text = raw;
  try {
    const parsed = JSON.parse(raw) as { errors?: Array<{ code?: unknown; title?: unknown; detail?: unknown }> };
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      text = parsed.errors
        .map((e) =>
          [e?.code, e?.title, e?.detail]
            .filter((x) => typeof x === "string" || typeof x === "number")
            .join(" "),
        )
        .join(" | ");
    } else if (typeof parsed === "object" && parsed !== null) {
      text = JSON.stringify(parsed);
    }
  } catch {
    // not JSON — keep the raw body (scrubbed below)
  }
  return text
    .replace(/(Bearer\s+|KEY|sk-)[A-Za-z0-9_\-]{8,}/gi, "$1<redacted>")
    .slice(0, 300);
}

export interface HandoffApi {
  listActiveCalls(): Promise<unknown>;
  speak(callControlId: string, text: string, voice: string, commandId: string): Promise<HandoffOp>;
  stopAudio(callControlId: string): Promise<HandoffOp>;
  /**
   * Dial the RC IVR leg unbridged; the response's ids are returned for capture.
   * `from` is the caller id presented to RC; when `diversion` is non-null it
   * activates Telnyx's verified caller-id passthrough.
   */
  dialRc(
    commandId: string,
    callerCallControlId: string,
    from: string,
    diversion: string | null,
  ): Promise<DialResult>;
  sendDtmf(callControlId: string, commandId: string): Promise<HandoffOp>;
  bridge(callerCallControlId: string, rcCallControlId: string): Promise<HandoffOp>;
  /** Call-Control transfer: the fallback path to the plain IVR (manual press 2). */
  transfer(callControlId: string, commandId: string): Promise<HandoffOp>;
  hangup(callControlId: string, commandId: string): Promise<HandoffOp>;
}

const opFromStatus = (status: number): HandoffOp =>
  status >= 200 && status < 300 ? "ok" : status === 404 || status === 422 ? "gone" : "failed";

/** Build the live REST implementation used in production. */
export function createHandoffApi(apiKey: string): HandoffApi {
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const post = async (path: string, body: unknown): Promise<HandoffOp> => {
    const res = await fetch(`${TELNYX_REST_BASE}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return opFromStatus(res.status);
  };
  const postDetail = async (
    path: string,
    body: unknown,
  ): Promise<{ op: HandoffOp; status: number | null; error: string | null; data: unknown }> => {
    let res: Response;
    try {
      res = await fetch(`${TELNYX_REST_BASE}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    } catch (e: unknown) {
      return {
        op: "failed",
        status: null,
        error: `network error: ${e instanceof Error ? e.message : String(e)}`,
        data: null,
      };
    }
    const raw = await res.text().catch(() => "");
    if (!res.ok) {
      return {
        op: opFromStatus(res.status),
        status: res.status,
        error: raw ? sanitizeDialError(raw) : null,
        data: null,
      };
    }
    // Successful dial: capture the response so identifiers are never guessed.
    let data: unknown = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    return { op: "ok", status: res.status, error: null, data };
  };
  return {
    listActiveCalls: () =>
      getJson(`/connections/${GATEWAY_CONNECTION_ID}/active_calls`, headers),
    speak: (ccid, text, voice, commandId) =>
      post(`/calls/${encodeURIComponent(ccid)}/actions/speak`, {
        payload: text,
        voice,
        language: "en-US",
        service_level: "premium",
        client_state: b64({ purpose: GATEWAY_FILLER_MARKER, gateway: ccid }),
        command_id: commandId,
      }),
    stopAudio: (ccid) =>
      // playback_stop clears queued and playing speak/playback audio on the leg.
      // Best-effort: any failure here must not affect the bridged call.
      post(`/calls/${encodeURIComponent(ccid)}/actions/playback_stop`, {}),
    dialRc: async (commandId, callerCallControlId, from, diversion) => {
      const detail = await postDetail("/calls", {
        connection_id: GATEWAY_CONNECTION_ID,
        to: IVR_DESTINATION,
        from,
        // Verified caller-id passthrough: Telnyx only accepts `from` when an
        // active inbound call matches (to = diversion, from = from). Omitted
        // entirely when null so the wire format is unchanged for the fixed-id
        // dial.
        ...(diversion ? { diversion } : {}),
        timeout_secs: IVR_DIAL_TIMEOUT_SECS,
        // No link_to: the RC IVR audio must stay isolated from the caller.
        // The marker lets the webhook handler route RC-leg events to this
        // actor, and carries the owner id for exact routing.
        client_state: b64({ purpose: HANDOFF_OUTBOUND_MARKER, gateway: callerCallControlId }),
        command_id: commandId,
      });
      if (detail.op !== "ok") {
        console.error(
          "[dispatch-gateway] dial rejected:",
          detail.status ?? "(no response)",
          detail.error ?? "(empty body)",
        );
        return { ...DIAL_NONE, op: detail.op, status: detail.status, error: detail.error };
      }
      const d = (detail.data as { data?: Record<string, unknown> } | null)?.data ?? {};
      const result: DialResult = {
        op: "ok",
        status: detail.status,
        error: null,
        callControlId: typeof d.call_control_id === "string" ? d.call_control_id : null,
        callLegId: typeof d.call_leg_id === "string" ? d.call_leg_id : null,
        callSessionId: typeof d.call_session_id === "string" ? d.call_session_id : null,
      };
      console.log(
        `[dispatch-gateway] dial accepted: rc=${result.callControlId ?? "?"} session=${result.callSessionId ?? "?"}`,
      );
      return result;
    },
    sendDtmf: (ccid, commandId) =>
      post(`/calls/${encodeURIComponent(ccid)}/actions/send_dtmf`, {
        digits: IVR_OPTION_DIGIT,
        duration_millis: 250,
        command_id: commandId,
      }),
    bridge: (caller, rc) =>
      post(`/calls/${encodeURIComponent(caller)}/actions/bridge`, {
        call_control_id: rc,
        prevent_double_bridge: true,
        command_id: `handoff-bridge-${caller}`,
      }),
    transfer: (ccid, commandId) =>
      post(`/calls/${encodeURIComponent(ccid)}/actions/transfer`, {
        to: IVR_DESTINATION,
        command_id: commandId,
      }),
    hangup: (ccid, commandId) =>
      post(`/calls/${encodeURIComponent(ccid)}/actions/hangup`, { command_id: commandId }),
  };
}

async function getJson(path: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${TELNYX_REST_BASE}${path}`, { headers: { Authorization: headers.Authorization } });
  if (!res.ok) throw new Error(`telnyx GET ${path} failed: ${res.status}`);
  return res.json();
}

/** base64 of a small JSON object (Edge-compatible: no Buffer). */
function b64(obj: Record<string, string>): string {
  return btoa(JSON.stringify(obj));
}

interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  setAlarm(when: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm?(): Promise<void>;
}

const STATE_KEY = "handoff";

/** Stub surface the webhook handler uses to reach one gateway actor. */
export interface GatewayActorStubLike {
  start(
    callerCallControlId: string,
    ttsVoice: string,
    callerNumber?: string | null,
  ): Promise<{ started: boolean; outcome: string | null }>;
  notifyEvent(eventType: string, payload: Record<string, unknown>): Promise<void>;
}

export interface GatewayActorNamespaceLike {
  idFromName(name: string): GatewayActorStubLike;
}

interface ActorLikeEnv {
  [key: string]: unknown;
}

/**
 * Durable per-call gateway. One actor instance per call (id = the gateway
 * caller leg id, prefixed `handoff-`). Every command carries a deterministic
 * command_id and the storage markers make redelivered webhooks/alarms inert.
 */
export class DispatchHandoff extends StatefulActor<ActorLikeEnv> {
  declare ctx: ActorContext;
  declare env: ActorLikeEnv;

  /** Test hooks: override the ambient SECRETS accessor / REST API when set. */
  secretsOverride?: SecretsLike | null;
  apiOverride?: HandoffApi | null;

  constructor(ctx: ActorContext, env: ActorLikeEnv) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  /**
   * Begin the gateway hand-off: dial the RC leg immediately and schedule the
   * polling alarm. Concurrency-safe: all invocations run through a
   * single-flight chain, and the durable state guard early-returns on ANY
   * pre-existing state (active, settled, or past its deadline) — a
   * redelivered call.initiated can never restart the hand-off or dial again.
   */
  async start(
    callerCallControlId: string,
    ttsVoice: string,
    callerNumber: string | null = null,
  ): Promise<{ started: boolean; outcome: string | null }> {
    const result = this.startChain.then(() =>
      this.startOnce(callerCallControlId, ttsVoice, callerNumber),
    );
    this.startChain = result.catch(() => undefined);
    return result;
  }

  /** Serializes concurrent start() invocations within this actor instance. */
  private startChain: Promise<unknown> = Promise.resolve();

  private async startOnce(
    callerCallControlId: string,
    ttsVoice: string,
    callerNumber: string | null,
  ): Promise<{ started: boolean; outcome: string | null }> {
    const prev = await this.ctx.storage.get<HandoffState>(STATE_KEY);
    if (prev) {
      // ANY existing state — active, settled, or past its deadline — wins.
      // Re-running the dial here is exactly what created the Nov 25 orphan
      // RC call: a stale webhook redelivery (attempt 3, ~35 s after the
      // caller leg had timed out) started a fresh actor, which dialed the
      // dispatch IVR as if the hand-off had never begun.
      return { started: false, outcome: prev.outcome };
    }
    const now = Date.now();
    const state: HandoffState = {
      callerCallControlId,
      ttsVoice,
      startedAt: now,
      settledAt: null,
      outcome: null,
      phase: "dialing",
      callerNumber: sanitizeCallerNumber(callerNumber),
      rcCallControlId: null,
      rcAnsweredAt: null,
      gwAnsweredAt: null,
      dtmfSentAt: null,
      fillerSpoken: 0,
      fillerPlaying: false,
      fillerLastIssuedAt: null,
      fillerLastEndedAt: null,
      rcMissingPolls: 0,
      callerMissingPolls: 0,
      polls: 0,
      fallbackTries: 0,
      lastError: null,
      dialStatus: null,
    };
    await this.ctx.storage.put(STATE_KEY, state);
    const api = await this.api();
    if (api) {
      // Liveness gate: a stale webhook delivery can name a caller leg that
      // already hung up (Nov 25: hangup_cause "timeout", delivered ~35 s
      // late). Verify the leg is still on the connection before speaking or
      // dialing; if it is gone, settle as stale with no dial, no filler and
      // no fallback transfer to a dead leg.
      if (!(await this.callerLegAlive(api, callerCallControlId))) {
        await this.settle(state, STALE_TRANSFER_OUTCOME, null);
        return { started: false, outcome: STALE_TRANSFER_OUTCOME };
      }
      // Caller audio first: the fast-path answer has already succeeded, so the
      // filler can start before anything else. The RC dial proceeds beneath
      // the filler audio. This closes the race where call.answered reached
      // notifyEvent before start() wrote state (the filler decision was then
      // dropped and the caller heard silence until the first alarm).
      // Same deterministic command_id + markers as the event path, so a
      // late-arriving call.answered can never double-speak.
      let spoken = false;
      let callerGone = false;
      try {
        const op = await api.speak(
          callerCallControlId,
          FILLER_INITIAL,
          ttsVoice,
          `handoff-filler-0-${callerCallControlId}`,
        );
        if (op === "gone") {
          callerGone = true;
        } else if (op === "ok") {
          spoken = true;
        }
        // "failed": leave the markers unset — the alarm path retries with the
        // same command_id, so no duplicate audio is possible.
      } catch {
        // Transient: the alarm path (fillerDue) recovers below.
      }
      const spokenState: HandoffState = spoken
        ? { ...state, fillerSpoken: 1, fillerPlaying: true, fillerLastIssuedAt: Date.now() }
        : state;
      if (callerGone) {
        await this.ctx.storage.put(STATE_KEY, spokenState);
        await this.runFallback(api, spokenState, "caller_gone_at_speak", state.outcome ?? "caller_gone");
        return { started: false, outcome: state.outcome ?? "caller_gone" };
      }
      await this.ctx.storage.put(STATE_KEY, spokenState);
      // Dial RC: verified caller-id passthrough first (crew member's number +
      // diversion), then the fixed Telnyx id when that dial is DEFINITIVELY
      // rejected. An ambiguous response (network error, timeout, 5xx, 429) is
      // retried ONCE with the SAME command_id — Telnyx dedupes Dial commands
      // by command_id, so a dial that may already have succeeded can never be
      // duplicated. If ambiguity persists, no further dial runs: dialStatus
      // stays "pending", notifyEvent adoption can still bind an RC leg that
      // actually exists, and the deadline fallback covers the case where none
      // does.
      let dial: DialResult | null = spokenState.callerNumber
        ? await this.dialWithRetry(api, spokenState, {
            commandId: `handoff-dial-${callerCallControlId}`,
            from: spokenState.callerNumber,
            diversion: HANDOFF_DIVERSION_NUMBER,
          })
        : null;
      if (!dial || dial.op !== "ok") {
        if (spokenState.callerNumber && dial && !isDefinitiveDialRejection(dial.status)) {
          // Ambiguous diverted dial: an RC leg may exist. Do not re-dial and
          // do not fall back yet — keep the hand-off alive and reconcile via
          // events (notifyEvent adoption, deadline fallback).
          const reason = `dial_ambiguous${dial.status ? `_${dial.status}` : "_none"}`;
          console.error("[dispatch-gateway] dial response ambiguous:", reason, dial.error ?? "");
          await this.ctx.storage.put(STATE_KEY, {
            ...spokenState,
            dialStatus: "pending",
            lastError: reason,
          });
          await this.ctx.storage.setAlarm(Date.now() + SOON_POLL_MS);
          return { started: true, outcome: null };
        }
        // No caller number to divert, or the diverted dial was definitively
        // rejected: dial with the fixed caller id.
        dial = await this.dialWithRetry(api, spokenState, {
          commandId: `handoff-dial-fixed-${callerCallControlId}`,
          from: HANDOFF_CALLER_ID,
          diversion: null,
        });
      }
      const finalDial = dial;
      if (finalDial.op !== "ok") {
        if (!isDefinitiveDialRejection(finalDial.status)) {
          // Ambiguous: an RC leg may exist. Do not re-dial and do not fall
          // back yet — keep the hand-off alive and reconcile via events.
          const reason = `dial_ambiguous${finalDial.status ? `_${finalDial.status}` : "_none"}`;
          console.error("[dispatch-gateway] dial response ambiguous:", reason, finalDial.error ?? "");
          await this.ctx.storage.put(STATE_KEY, {
            ...spokenState,
            dialStatus: "pending",
            lastError: reason,
          });
          await this.ctx.storage.setAlarm(Date.now() + SOON_POLL_MS);
          return { started: true, outcome: null };
        }
        const reason = `dial_failed${finalDial.status ? `_${finalDial.status}` : ""}`;
        console.error("[dispatch-gateway] dial did not create a leg:", reason, finalDial.error ?? "");
        // Definitive rejection: no leg was created. Immediate fallback — the
        // caller goes to the plain IVR (manual press 2).
        await this.runFallback(api, { ...spokenState, dialStatus: "failed" }, reason, "fallback_transfer");
        return { started: false, outcome: "fallback_transfer" };
      }
      // Re-read state before writing: an event-driven adoption (or a tick)
      // may have recorded the RC leg while the dial response was in flight —
      // never clobber it with the dial response.
      const fresh = (await this.ctx.storage.get<HandoffState>(STATE_KEY)) ?? spokenState;
      const patch: Partial<HandoffState> = { dialStatus: "dialed" };
      if (!fresh.rcCallControlId && finalDial.callControlId) patch.rcCallControlId = finalDial.callControlId;
      await this.ctx.storage.put(STATE_KEY, { ...fresh, ...patch });
      await this.ctx.storage.setAlarm(now + SOON_POLL_MS);
      return { started: true, outcome: null };
    }
    // No credentials resolved: fail closed — poll until the deadline, then the
    // tick will attempt (and fail, and settle) the fallback.
    await this.ctx.storage.setAlarm(now + SOON_POLL_MS);
    return { started: true, outcome: null };
  }

  /**
   * Verify the caller leg is still an active call on the gateway connection
   * before speaking or dialing. A leg missing from the active-calls listing
   * (confirmed by one re-check) is treated as gone. API failures are retried
   * once and then fail OPEN: dropping a live hand-off (no dial at all) is
   * far worse than the rare residual duplicate the downstream guards catch.
   */
  private async callerLegAlive(api: HandoffApi, callerCallControlId: string): Promise<boolean> {
    const isPresent = async () =>
      parseActiveCalls(await api.listActiveCalls()).some(
        (l) => l.call_control_id === callerCallControlId,
      );
    try {
      if (await isPresent()) return true;
      return await isPresent(); // one re-check rules out a cold listing
    } catch (first) {
      console.error(
        "[dispatch-gateway] liveness check failed:",
        first instanceof Error ? first.message : String(first),
      );
      try {
        return await isPresent();
      } catch (second) {
        console.error(
          "[dispatch-gateway] liveness check failed twice, failing open:",
          second instanceof Error ? second.message : String(second),
        );
        return true;
      }
    }
  }

  /**
   * Dial once; when the outcome is ambiguous, re-issue the IDENTICAL dial
   * (same command_id) exactly once — the platform dedupes it. Never a
   * fresh/alternate dial here.
   */
  private async dialWithRetry(
    api: HandoffApi,
    state: HandoffState,
    params: { commandId: string; from: string; diversion: string | null } | null,
  ): Promise<DialResult> {
    if (!params) return DIAL_NONE;
    try {
      let first: DialResult;
      try {
        first = await api.dialRc(params.commandId, state.callerCallControlId, params.from, params.diversion);
      } catch (e: unknown) {
        first = { ...DIAL_NONE, error: `dial error: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (first.op === "ok" || isDefinitiveDialRejection(first.status)) return first;
      console.error(
        "[dispatch-gateway] dial response ambiguous, retrying same command_id:",
        params.commandId,
        first.status ?? "(no response)",
      );
      return await api.dialRc(params.commandId, state.callerCallControlId, params.from, params.diversion);
    } catch (e: unknown) {
      return { ...DIAL_NONE, error: `dial error: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /**
   * Receive one webhook event for this call (caller leg or RC leg). Fast:
   * only bookkeeping and immediate caller audio happen here — everything else
   * runs on alarms.
   */
  async notifyEvent(eventType: string, payload: Record<string, unknown>): Promise<void> {
    const state = await this.ctx.storage.get<HandoffState>(STATE_KEY);
    if (!state || state.settledAt !== null) return;
    const ccid = typeof payload.call_control_id === "string" ? payload.call_control_id : "";
    const isCallerLeg = ccid === state.callerCallControlId;
    const isRcLeg = Boolean(state.rcCallControlId) && ccid === state.rcCallControlId;
    if (!isCallerLeg && !isRcLeg) {
      // Unknown leg. If it carries the gateway outbound marker naming this
      // actor as owner, it is an RC leg dialed for this hand-off that the
      // actor has not recorded (a lost dial response) or an orphan duplicate:
      // adopt the former, hang up the latter. Anything else stays ignored.
      const decision = decideOutboundLegEvent(state, ccid, eventType, payload, Date.now());
      if (!decision) return;
      await this.applyDecision(state, decision.patch, decision.action, decision.alarmAt);
      return;
    }
    let fillerEnded = false;
    if (eventType === "call.speak.ended") {
      fillerEnded = decodeClientState(payload.client_state).purpose === GATEWAY_FILLER_MARKER;
    }
    const decision = handleGatewayEvent(state, eventType, isCallerLeg, fillerEnded, Date.now());
    await this.applyDecision(state, decision.patch, decision.action, decision.alarmAt);
  }

  async alarm(_alarmInfo: AlarmInfo): Promise<void> {
    const state = await this.ctx.storage.get<HandoffState>(STATE_KEY);
    if (!state || state.settledAt !== null) return;
    const api = await this.api();
    if (!api) {
      await this.retryOrFail(state, new Error("no_api_key"));
      return;
    }
    let legs: ActiveCallLeg[];
    try {
      legs = parseActiveCalls(await api.listActiveCalls());
    } catch (e: unknown) {
      await this.retryOrFail(state, e);
      return;
    }
    const decision = evaluateGatewayTick(state, legs, Date.now());
    await this.applyDecision(state, decision.patch ?? {}, decision, null);
  }

  /** Diagnostic for /debug endpoints: never exposes credentials. */
  async debugState(): Promise<HandoffState | null> {
    return (await this.ctx.storage.get<HandoffState>(STATE_KEY)) ?? null;
  }

  private async applyDecision(
    state: HandoffState,
    patch: Partial<HandoffState>,
    action: HandoffAction | null,
    alarmAt: number | null,
  ): Promise<void> {
    if (!action) {
      await this.ctx.storage.put(STATE_KEY, { ...state, ...patch });
      if (alarmAt !== null) await this.scheduleAlarmEarlier(alarmAt);
      return;
    }
    const api = await this.api();
    if (!api) {
      await this.retryOrFail(state, new Error("no_api_key"), patch);
      return;
    }

    if (action.action === "retry") {
      await this.ctx.storage.put(STATE_KEY, {
        ...state,
        ...patch,
        polls: state.polls + 1,
      });
      await this.ctx.storage.setAlarm(Date.now() + action.delayMs);
      return;
    }

    if (action.action === "speak") {
      const op = await api.speak(state.callerCallControlId, action.text, state.ttsVoice, action.commandId);
      if (op === "gone") {
        await this.runFallback(api, state, "caller_gone_at_speak", state.outcome ?? "caller_gone");
        return;
      }
      if (op === "ok") {
        await this.ctx.storage.put(STATE_KEY, {
          ...state,
          ...patch,
          fillerSpoken: state.fillerSpoken + 1,
          fillerPlaying: true,
          polls: state.polls + 1,
        });
      } else {
        // Transient failure: keep the line unspoken; the deterministic
        // command_id lets the next tick retry without duplicating audio.
        await this.ctx.storage.put(STATE_KEY, { ...state, ...patch, polls: state.polls + 1 });
      }
      await this.ctx.storage.setAlarm(Date.now() + SOON_POLL_MS);
      return;
    }

    if (action.action === "dtmf") {
      const op = await api.sendDtmf(action.callControlId, action.commandId);
      if (op === "ok") {
        await this.ctx.storage.put(STATE_KEY, {
          ...state,
          ...patch,
          phase: "bridging",
          dtmfSentAt: Date.now(),
          polls: state.polls + 1,
        });
        await this.ctx.storage.setAlarm(Date.now() + BRIDGE_AFTER_DTMF_MS);
        return;
      }
      if (op === "gone") {
        await this.runFallback(api, { ...state, ...patch }, "rc_gone_at_dtmf", "rc_lost");
        return;
      }
      // Non-definitive failure: retry with the SAME command_id (platform
      // dedupes any double-fire).
      await this.retryOrFail(state, new Error("send_dtmf failed"), patch);
      return;
    }

    if (action.action === "bridge") {
      if (action.stopCallerAudio) {
        await api.stopAudio(action.caller).catch(() => undefined);
      }
      const op = await api.bridge(action.caller, action.rc);
      if (op === "ok") {
        await this.settle({ ...state, ...patch }, "bridged", null);
        return;
      }
      if (op === "gone") {
        await this.runFallback(api, { ...state, ...patch }, "rc_gone_at_bridge", "rc_lost");
        return;
      }
      await this.retryOrFail(state, new Error("bridge failed"), patch);
      return;
    }

    if (action.action === "fallback") {
      await this.runFallback(api, { ...state, ...patch }, state.lastError ?? "fallback", state.outcome ?? "fallback_transfer");
      return;
    }

    if (action.action === "hangupOrphan") {
      // A second marked outbound leg for this same caller: hang it up before
      // it reaches a dispatcher (it can never be bridged).
      await api.hangup(action.callControlId, `handoff-cleanup-${action.callControlId}`).catch(() => undefined);
      await this.ctx.storage.put(STATE_KEY, { ...state, ...patch, polls: state.polls + 1 });
      return;
    }

    // settle
    await this.settle({ ...state, ...patch }, action.outcome, action.hangupRc);
  }

  /**
   * The never-assistant-dependent fallback: stop filler audio and Call-Control
   * transfer the caller straight to the dispatch IVR, where a human presses 2.
   * Cleans up the RC leg when it is still ours (no orphans).
   */
  private async runFallback(api: HandoffApi, state: HandoffState, reason: string, outcome: string) {
    await this.ctx.storage.put(STATE_KEY, {
      ...state,
      fallbackTries: state.fallbackTries + 1,
      lastError: reason,
    });
    await api.stopAudio(state.callerCallControlId).catch(() => undefined);
    const op = await api.transfer(
      state.callerCallControlId,
      `handoff-fallback-${state.callerCallControlId}`,
    );
    if (state.rcCallControlId && state.phase !== "bridged") {
      await api.hangup(
        state.rcCallControlId,
        `handoff-cleanup-${state.rcCallControlId}`,
      ).catch(() => undefined);
    }
    if (op === "ok" || op === "gone" || state.fallbackTries >= 2) {
      await this.settle({ ...state, fallbackTries: state.fallbackTries + 1, lastError: reason }, outcome, null);
      return;
    }
    // Transient transfer failure: one more attempt on the next tick.
    await this.ctx.storage.setAlarm(Date.now() + SOON_POLL_MS);
  }

  private async retryOrFail(state: HandoffState, cause: unknown, patch: Partial<HandoffState> = {}) {
    const now = Date.now();
    if (now - state.startedAt < HANDOFF_DEADLINE_MS) {
      await this.ctx.storage.put(STATE_KEY, { ...state, ...patch, polls: state.polls + 1 });
      await this.ctx.storage.setAlarm(now + SOON_POLL_MS);
      return;
    }
    console.error("[dispatch-gateway] gave up:", cause instanceof Error ? cause.message : cause);
    const api = await this.api();
    if (api) {
      await this.runFallback(api, state, cause instanceof Error ? cause.message : String(cause), "fallback_transfer");
      return;
    }
    await this.settle(state, "error", null);
  }

  private async settle(state: HandoffState, outcome: string, hangupRc: string | null) {
    await this.ctx.storage.put(STATE_KEY, {
      ...state,
      settledAt: Date.now(),
      outcome,
      phase: outcome === "bridged" ? "bridged" : state.phase,
    });
    if (hangupRc && state.phase !== "bridged") {
      const api = await this.api();
      await api?.hangup(hangupRc, `handoff-cleanup-${hangupRc}`).catch(() => undefined);
    }
    await this.ctx.storage.deleteAlarm?.();
    console.log(`[dispatch-gateway] done: ${outcome}`);
  }

  /** Never move an alarm later — only earlier (event-driven deadlines). */
  private async scheduleAlarmEarlier(at: number) {
    const cur = await this.ctx.storage.getAlarm?.();
    if (cur === null || cur === undefined || at < cur) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  private async api(): Promise<HandoffApi | null> {
    if (this.apiOverride !== undefined) return this.apiOverride;
    const key = await resolveApiKey(this.env, this.secretsOverride);
    if (!key) return null; // fail closed: never act without credentials
    return createHandoffApi(key);
  }
}

function decodeClientState(clientState: unknown): Record<string, string> {
  if (typeof clientState !== "string" || !clientState) return {};
  try {
    const decoded = JSON.parse(atob(clientState)) as unknown;
    return decoded && typeof decoded === "object" ? (decoded as Record<string, string>) : {};
  } catch {
    return {};
  }
}
