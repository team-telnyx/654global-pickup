// IvrDtmfScheduler — durable alarm-based scheduler that presses "2" on the
// dispatch IVR after the native transfer (Step 5B, Option C).
//
// Why an actor: the assistant's native Transfer Tool bridges the caller to the
// 654Global IVR (+1 850-574-2312) with no DTMF of its own, and the platform
// transfer-completion window (~5 s) makes `extension`-based auto-DTMF unusable
// (a delayed `extension` tears both legs down). The live experiment proved REST
// `send_dtmf("2")` on the transferred outbound IVR leg works. This actor waits
// on a durable alarm — never a background sleep — until the IVR leg has been
// answered ~9.5 s, verifies the leg beyond doubt, then fires exactly one digit.
//
// Safety rails (never violated):
//   • The caller's call_control_id arrives via a preset webhook field, never
//     from the LLM.
//   • The target leg must be: in the SAME call_session as the caller leg,
//     a different call_control_id, and verified via the call-events `dial`
//     payload as dialing the dispatch destination. One candidate or none.
//   • Exactly one DTMF per arm: command_id is derived from the call session,
//     and a `sent` marker in actor storage makes re-fire impossible.
//   • Any failure path leaves the caller connected to the IVR (they can press
//     2 manually); this code never hangs up or modifies the call.

import {
  StatefulActor,
  env as edgeEnv,
  type ActorContext,
  type AlarmInfo,
} from "@telnyx/edge-runtime";

/** Dispatch IVR destination — the only number a DTMF may ever be sent for. */
export const IVR_DESTINATION = "+18505742312";
/** Assistant-owned TeXML connection the outbound IVR leg is dialed on. */
export const ASSISTANT_CONNECTION_ID = "3092599363952706751";
/** Silence after the IVR answers before the Option-2 digit is sent. */
export const IVR_DWELL_MS = 9_500;
/** First alarm fires this long after arming (covers filler + transfer dial + IVR answer). */
export const FIRST_ALARM_DELAY_MS = 12_000;
/** Poll cadence while waiting for the leg to appear/answer/events to land. */
export const POLL_INTERVAL_MS = 3_000;
/** Hard stop: after this long past arming, give up (caller presses 2 manually). */
export const ARM_DEADLINE_MS = 150_000;
/** The single digit that selects Live Dispatch on the IVR. */
export const IVR_OPTION_DIGIT = "2";

const TELNYX_REST_BASE = "https://api.telnyx.com/v2";

/** Persistent arm state for one armed call. */
export interface ArmState {
  callerCallControlId: string;
  armedAt: number;
  /** Set the first time the DTMF is issued (success or terminal failure). */
  settledAt: number | null;
  /** How the arm ended: sent | caller_gone | ambiguous | wrong_target | ivr_not_woke | error. */
  outcome: string | null;
  polls: number;
  /**
   * True only when the arm-time snapshot proved the caller's session contained
   * no sibling leg yet — i.e. the scheduler was armed BEFORE the native
   * transfer dialed. With this proof, a later single answered sibling in the
   * same session can only be the transfer's dispatch leg, so the DTMF can
   * fire without waiting for the laggy call-events pipeline. False (or null
   * in older stored state) forces the events-based verification fallback.
   */
  preTransferProven: boolean;
}

/** One entry from the active-calls listing (fields as the API returns them). */
export interface ActiveCallLeg {
  call_control_id: string;
  call_leg_id: string;
  call_session_id: string;
  answered_timestamp: number | null;
}

/** Verdict on whether the candidate leg's dial event proves the destination. */
export type DialVerification = "verified" | "pending" | "mismatch";

// ── Pure decision logic (unit-tested directly) ──────────────────────────────

/**
 * Decide what one alarm tick should do, given the live leg snapshot.
 * Pure: no network, no storage — the actor shell applies the decision.
 */
export function evaluateAlarmTick(
  state: ArmState,
  legs: ActiveCallLeg[],
  dial: DialVerification,
  now: number,
): { action: "fire" | "retry" | "abort"; delayMs?: number; reason?: string } {
  if (state.settledAt !== null) {
    return { action: "abort", reason: "already_settled" };
  }
  const callerLeg = legs.find((l) => l.call_control_id === state.callerCallControlId);
  if (!callerLeg) {
    return { action: "abort", reason: "caller_gone" };
  }
  const session = callerLeg.call_session_id;
  const candidates = legs.filter(
    (l) => l.call_session_id === session && l.call_control_id !== state.callerCallControlId,
  );
  if (candidates.length > 1) {
    return { action: "abort", reason: "ambiguous" };
  }
  if (candidates.length === 0) {
    // Transfer dial may not have happened yet, or the IVR leg dropped.
    return pastDeadline(state, now, "no_transfer_leg");
  }
  if (dial === "mismatch") {
    return { action: "abort", reason: "wrong_target" };
  }
  if (dial === "pending" && !state.preTransferProven) {
    return pastDeadline(state, now, "dial_unverified");
  }
  // Verified via call events, or proven-by-construction: the arm-time
  // snapshot proved no sibling existed before the transfer dialed, so a
  // single answered sibling in the same session is the dispatch leg.
  const answered = candidates[0].answered_timestamp;
  if (!answered) {
    return pastDeadline(state, now, "ivr_not_answered");
  }
  const elapsed = now - answered * 1000;
  if (elapsed < IVR_DWELL_MS) {
    return { action: "retry", delayMs: Math.max(500, IVR_DWELL_MS - elapsed) };
  }
  return { action: "fire" };
}

function pastDeadline(
  state: ArmState,
  now: number,
  reason: string,
): { action: "retry" | "abort"; reason: string; delayMs?: number } {
  if (now - state.armedAt >= ARM_DEADLINE_MS) {
    return { action: "abort", reason };
  }
  return { action: "retry", delayMs: POLL_INTERVAL_MS, reason };
}

/** Map a raw active-calls API payload to legs (tolerant of shape drift). */
export function parseActiveCalls(payload: unknown): ActiveCallLeg[] {
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  return data
    .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
    .map((e) => ({
      call_control_id: String(e.call_control_id ?? ""),
      call_leg_id: String(e.call_leg_id ?? ""),
      call_session_id: String(e.call_session_id ?? ""),
      answered_timestamp:
        typeof e.answered_timestamp === "number" ? e.answered_timestamp : null,
    }))
    .filter((l) => l.call_control_id && l.call_session_id);
}

/**
 * Verify from a candidate leg's call events that its `dial` command targets
 * the dispatch IVR. "pending" covers the events-pipeline lag; only a dial
 * event naming a DIFFERENT destination is a mismatch (abort, never send).
 */
export function verifyDial(events: unknown): DialVerification {
  const data = (events as { data?: unknown })?.data;
  if (!Array.isArray(data)) return "pending";
  for (const e of data as Array<Record<string, unknown>>) {
    if (e.name !== "dial" && e.name !== "call_initiated") continue;
    const to = (e.payload as Record<string, unknown> | undefined)?.to;
    if (typeof to !== "string" || !to) continue;
    return normalizeNumber(to) === normalizeNumber(IVR_DESTINATION)
      ? "verified"
      : "mismatch";
  }
  return "pending";
}

function normalizeNumber(n: string): string {
  return `+${n.replace(/\D/g, "")}`;
}

// ── The actor shell (thin: network + storage around the pure logic) ─────────

export interface IvrApi {
  listActiveCalls(): Promise<unknown>;
  listLegEvents(callLegId: string): Promise<unknown>;
  sendDtmf(callControlId: string, commandId: string): Promise<"ok" | "gone" | "failed">;
}

export interface ActorLikeEnv {
  TELNYX_API_KEY?: unknown;
  [key: string]: unknown;
}

/** Minimal surface of the edge-runtime ambient secrets accessor. */
export interface SecretsLike {
  get(handle: string): Promise<string>;
}

/** Where the API key was found — never the value itself. */
export type ApiKeySource = "env" | "process" | "secrets" | "none";

export interface ApiKeyResolution {
  key: string | null;
  source: ApiKeySource;
}

/**
 * Resolve the Call Control REST key, or null when no source has one
 * (fail closed). Sources, in order:
 *   1. explicit env binding (umbrella projects / local dev injection),
 *   2. process.env (local dev),
 *   3. the edge-runtime ambient SECRETS accessor — the supported mechanism on
 *      deployed Edge (see telnyx-env.d.ts: secrets declared in telnyx.toml are
 *      exposed via `env.SECRETS.get("<binding>")`, not as string bindings).
 * This is the fix for the production `no_api_key` failure: the deployed actor
 * env carries only the SECRETS accessor, so source 3 is what makes the key
 * reachable there. Values are never logged or returned.
 */
export async function resolveApiKeyDetail(
  envLike?: { TELNYX_API_KEY?: unknown } | null,
  secretsLike?: SecretsLike | null,
  processEnv?: Record<string, string | undefined> | null,
): Promise<ApiKeyResolution> {
  const direct = envLike?.TELNYX_API_KEY;
  if (typeof direct === "string" && direct) return { key: direct, source: "env" };

  const procEnv =
    processEnv !== undefined
      ? processEnv
      : typeof process !== "undefined"
        ? (process.env as Record<string, string | undefined>)
        : null;
  const procKey = procEnv?.TELNYX_API_KEY;
  if (typeof procKey === "string" && procKey) return { key: procKey, source: "process" };

  // When secretsLike is omitted, fall back to the ambient accessor (deployed
  // behavior); an explicit null skips the ambient lookup (deterministic tests).
  const secrets =
    secretsLike !== undefined
      ? secretsLike
      : (edgeEnv as { SECRETS?: SecretsLike | undefined }).SECRETS;
  if (secrets) {
    try {
      const value = await secrets.get("TELNYX_API_KEY");
      if (value) return { key: value, source: "secrets" };
    } catch {
      // Not configured in this runtime — leave unset; fail closed.
    }
  }
  return { key: null, source: "none" };
}

/** Convenience wrapper: just the key, or null. */
export async function resolveApiKey(
  envLike?: { TELNYX_API_KEY?: unknown } | null,
  secretsLike?: SecretsLike | null,
  processEnv?: Record<string, string | undefined> | null,
): Promise<string | null> {
  return (await resolveApiKeyDetail(envLike, secretsLike, processEnv)).key;
}

interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  setAlarm(when: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

/** Build the live REST implementation used in production. */
export function createIvrApi(apiKey: string): IvrApi {
  const get = async (path: string): Promise<unknown> => {
    const res = await fetch(`${TELNYX_REST_BASE}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) {
      throw new Error(`telnyx GET ${path} failed: ${res.status}`);
    }
    return res.json();
  };
  return {
    listActiveCalls: () => get(`/connections/${ASSISTANT_CONNECTION_ID}/active_calls`),
    listLegEvents: (legId: string) =>
      get(`/call_events?filter[leg_id]=${encodeURIComponent(legId)}&page[size]=50`),
    sendDtmf: async (callControlId: string, commandId: string) => {
      const res = await fetch(
        `${TELNYX_REST_BASE}/calls/${encodeURIComponent(callControlId)}/actions/send_dtmf`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            digits: IVR_OPTION_DIGIT,
            duration_millis: 250,
            command_id: commandId,
          }),
        },
      );
      if (res.ok) return "ok";
      // 422 / 90018 "Call has already ended" — the call is over; terminal.
      if (res.status === 422 || res.status === 404) return "gone";
      return "failed";
    },
  };
}

const ARM_KEY = "arm";

/**
 * Durable per-call scheduler. One actor instance per armed call (id = the
 * caller's call_control_id). The alarm handler is idempotent: storage's
 * `settledAt` marker plus the deterministic command_id guarantee that at-most
 * one DTMF is ever delivered, even across alarm redelivery.
 */
export class IvrDtmfScheduler extends StatefulActor<ActorLikeEnv> {
  declare ctx: ActorContext;
  declare env: ActorLikeEnv;

  /** Test hook: overrides the ambient SECRETS accessor when set. */
  secretsOverride?: SecretsLike | null;

  /** Test hook: replaces the live REST API (arm/alarm-path unit tests). */
  apiOverride?: IvrApi | null;

  constructor(ctx: ActorContext, env: ActorLikeEnv) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  /** Register a call for auto-DTMF. Called from the /tools/ivr-arm route. */
  async arm(callerCallControlId: string): Promise<void> {
    const prev = await this.ctx.storage.get<ArmState>(ARM_KEY);
    const now = Date.now();
    const state: ArmState = {
      callerCallControlId,
      armedAt: now,
      settledAt: null,
      outcome: null,
      polls: 0,
      preTransferProven: false,
    };
    // Pre-transfer snapshot: if the caller leg exists right now and its
    // session has NO sibling leg, the native transfer has not dialed yet, so
    // any later single sibling in that session is the transfer's dispatch
    // leg — the armed scheduler may navigate it without the call-events lag.
    // Anything else (caller not visible, API failure, sibling already
    // present) leaves the flag false and the strict events fallback in charge.
    const api = this.apiOverride ?? (await this.resolveApi());
    if (api) {
      try {
        const legs = parseActiveCalls(await api.listActiveCalls());
        const callerLeg = legs.find((l) => l.call_control_id === callerCallControlId);
        const siblings = callerLeg
          ? legs.filter(
              (l) =>
                l.call_session_id === callerLeg.call_session_id &&
                l.call_control_id !== callerCallControlId,
            )
          : null;
        state.preTransferProven = siblings !== null && siblings.length === 0;
      } catch {
        state.preTransferProven = false;
      }
    }
    if (prev && !prev.settledAt && prev.armedAt !== now) {
      // Re-arm of a still-pending prior arm: the new call's timer wins.
      state.polls = prev.polls;
    }
    await this.ctx.storage.put(ARM_KEY, state);
    await this.ctx.storage.setAlarm(now + FIRST_ALARM_DELAY_MS);
    // Diagnostic: which call armed the scheduler (ids are not credentials).
    console.log(
      `[ivr-scheduler] armed ${callerCallControlId} preTransferProven=${state.preTransferProven}`,
    );
  }

  async alarm(_alarmInfo: AlarmInfo): Promise<void> {
    const state = await this.ctx.storage.get<ArmState>(ARM_KEY);
    if (!state) return;
    if (state.settledAt !== null) return; // idempotent: never settle twice

    const api = await this.resolveApi();
    if (!api) {
      await this.settle(state, "error", "no_api_key");
      return;
    }

    let legs: ActiveCallLeg[];
    try {
      legs = parseActiveCalls(await api.listActiveCalls());
    } catch (e: unknown) {
      await this.retryOrFail(state, [], e);
      return;
    }

    const tick = evaluateAlarmTick(state, legs, "pending", Date.now());
    if (tick.action === "abort") {
      await this.settle(state, tick.reason ?? "error", "caller_leg");
      return;
    }

    const callerLeg = legs.find((l) => l.call_control_id === state.callerCallControlId);
    const candidates = callerLeg
      ? legs.filter(
          (l) =>
            l.call_session_id === callerLeg.call_session_id &&
            l.call_control_id !== state.callerCallControlId,
        )
      : [];
    const candidate = candidates.length === 1 ? candidates[0] : null;

    // Verify the candidate's dial destination from its call events before
    // any send. This is the Phase B conflict guard: while the gateway
    // hand-off is enabled, the assistant's transfer targets the SIP gateway
    // (which dials RC and navigates the IVR itself), so a stale armed
    // scheduler must never press "2" at the gateway leg. A dial event naming
    // anything other than the dispatch IVR is a definitive mismatch → abort
    // without sending.
    //
    // The fetch is conditional so the Option C fast path is untouched while
    // the gateway flag is off: no extra call-events request is made, and the
    // pre-transfer-proven arm fires exactly as before. With the flag on, the
    // verification runs on every firing path (not just the non-proven
    // fallback). "pending" (events lag or fetch failure) preserves Option C
    // timing: with preTransferProven the DTMF still fires without waiting
    // for the laggy events pipeline, exactly as before.
    const gatewayOn =
      this.env.DISPATCH_GATEWAY_ENABLED === "true" ||
      (typeof process !== "undefined" && process.env.DISPATCH_GATEWAY_ENABLED === "true");
    let dial: DialVerification = "pending";
    if (candidate && candidate.answered_timestamp && (!state.preTransferProven || gatewayOn)) {
      try {
        dial = verifyDial(await api.listLegEvents(candidate.call_leg_id));
      } catch {
        dial = "pending"; // transient; the retry loop re-checks
      }
    }
    if (dial === "mismatch") {
      await this.settle(state, "wrong_target", "events");
      return;
    }
    const decided = evaluateAlarmTick(state, legs, dial, Date.now());

    if (decided.action === "retry") {
      const next = Date.now() + (decided.delayMs ?? POLL_INTERVAL_MS);
      console.log(
        `[ivr-scheduler] poll ${state.polls + 1}: ${decided.reason ?? "dwell"} (next in ${decided.delayMs ?? POLL_INTERVAL_MS}ms)`,
      );
      await this.ctx.storage.put(ARM_KEY, { ...state, polls: state.polls + 1 });
      await this.ctx.storage.setAlarm(next);
      return;
    }
    if (decided.action === "abort") {
      await this.settle(state, decided.reason ?? "error", candidate ? "events" : "caller_leg");
      return;
    }

    // Fire: exactly one digit, deterministic command_id for platform-side
    // idempotency in addition to the storage marker.
    const commandId = `ivr-option2-${candidate!.call_session_id}`;
    console.log(
      `[ivr-scheduler] sending dtmf ${IVR_OPTION_DIGIT} to ${candidate!.call_control_id} (${commandId})`,
    );
    const result = await api.sendDtmf(candidate!.call_control_id, commandId);
    console.log(`[ivr-scheduler] dtmf response: ${result}`);
    if (result === "ok") {
      await this.settle(state, "sent", candidate!.call_control_id);
      return;
    }
    if (result === "gone") {
      await this.settle(state, "caller_gone", candidate!.call_control_id);
      return;
    }
    // Non-definitive failure: the request may not have been processed.
    // Retry with the SAME command_id so the platform dedupes any double-fire.
    await this.retryOrFail(state, legs, new Error("send_dtmf failed"));
  }

  private async retryOrFail(state: ArmState, legs: ActiveCallLeg[], cause: unknown) {
    const tick = evaluateAlarmTick(state, legs, "pending", Date.now());
    if (tick.action === "retry" && Date.now() - state.armedAt < ARM_DEADLINE_MS) {
      await this.ctx.storage.put(ARM_KEY, { ...state, polls: state.polls + 1 });
      await this.ctx.storage.setAlarm(Date.now() + (tick.delayMs ?? POLL_INTERVAL_MS));
      return;
    }
    console.error("[ivr-scheduler] gave up:", cause instanceof Error ? cause.message : cause);
    await this.settle(state, "error", "retry_exhausted");
  }

  private async settle(state: ArmState, outcome: string, detail: string) {
    await this.ctx.storage.put(ARM_KEY, {
      ...state,
      settledAt: Date.now(),
      outcome,
    });
    await this.ctx.storage.deleteAlarm?.();
    console.log(`[ivr-scheduler] done: ${outcome} (${detail})`);
  }

  private async resolveApi(): Promise<IvrApi | null> {
    if (this.apiOverride) return this.apiOverride;
    const key = await resolveApiKey(this.env, this.secretsOverride);
    if (!key) return null;
    return createIvrApi(key);
  }

  /**
   * Diagnostic for the /debug/ivr/probe route: does a REST key resolve in this
   * actor context, and from which source? Never exposes the value itself.
   */
  async probe(): Promise<{ apiKeyConfigured: boolean; source: ApiKeySource }> {
    const { key, source } = await resolveApiKeyDetail(this.env, this.secretsOverride);
    return { apiKeyConfigured: key !== null, source };
  }
}
