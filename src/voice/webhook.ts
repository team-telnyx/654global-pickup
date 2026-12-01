// Voice webhook event handler (Step 4B).
//
// Maps Call Control webhook events onto a per-call agent stub and the Call
// Control actions. All I/O is injected (the agent stub and the call actions),
// so this module is unit-testable without network or actors.

import { GREETING, PROCESSING_ERROR_REPLY, SILENCE_MAX_MS, SILENCE_TIMEOUT_MS, HOLD_SILENCE_MAX_MS, TTS_FALLBACK_VOICE } from "./prompts.ts";
import { GATEWAY_SIP_HOST, GATEWAY_FILLER_MARKER, HANDOFF_OUTBOUND_MARKER } from "./dispatch-handoff.ts";
import { mergeSplitFlight } from "./flight.ts";
import type { AgentTurnStart } from "./turn.ts";

// HANDOFF_OUTBOUND_MARKER (and GATEWAY_FILLER_MARKER) are defined by the
// gateway actor module; re-exported here for compatibility with existing
// imports (tests, routes).
export { HANDOFF_OUTBOUND_MARKER, GATEWAY_FILLER_MARKER };

export type SpeakStage = "greeting" | "reply" | "reprompt" | "ack";

export interface ActionResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface VoiceCallActions {
  answer(): Promise<ActionResult>;
  speak(text: string, stage: SpeakStage, voiceOverride?: string): Promise<ActionResult>;
  stopSpeaking(): Promise<ActionResult>;
  startTranscription(): Promise<ActionResult>;
  stopTranscription(): Promise<ActionResult>;
  hangup(): Promise<ActionResult>;
}

/** Subset of the agent surface the webhook drives. */
export interface VoiceAgentStub {
  recordStart(callControlId: string, from: string, to: string): Promise<void>;
  setPhase(phase: string): Promise<void>;
  appendUser(text: string): Promise<void>;
  respond(): Promise<string>;
  /** Two-phase turn: immediate ack/ready reply plus a deferred final reply. */
  respondStart(): Promise<AgentTurnStart>;
  /** Increment the per-call turn token; drops stale replies after barge-in. */
  bumpTurn(): Promise<number>;
  /** Record the ack text for echo filtering and speak-failure retry. */
  noteAck(text: string): Promise<void>;
  /** Set/clear the "caller is holding" flag (extends silence once). */
  setCallerHolding(holding: boolean): Promise<void>;
  finishCall(): Promise<void>;
  recordEvent(event: {
    eventType: string;
    at: number;
    payloadSummary: string;
    action?: string;
    error?: string;
  }): Promise<void>;
  isOwnSpeech(transcript: string): Promise<boolean>;
  /**
   * One-shot guard for speak-failure retries: returns true the first time a
   * stage is marked (retry allowed), false afterwards (no retry loops).
   */
  markSpeakRetried(stage: string): Promise<boolean>;
  /**
   * One-shot guard so transcription starts exactly once per call (see
   * call.speak.ended). Returns true the first time (should start), false after.
   */
  markTranscriptionStarted(): Promise<boolean>;
  getDebugState(): Promise<{
    state: {
      phase?: string;
      listeningSince?: number;
      lastReply?: string;
      lastAck?: string;
      lastTranscript?: string;
      lastTranscriptAt?: number;
      lastProcessedTurn?: { text: string; at: number };
      turnSeq?: number;
      callerHolding?: boolean;
    };
    messageCount: number;
    lastMessage: unknown;
  }>;
}

/** Deps for scheduleSilenceCheck: delay, then run the named timeout handler. */
export type ScheduleSilenceCheck = (
  kind: "reprompt" | "hangup",
  delayMs: number,
) => void;

export interface VoiceDeps {
  agent: VoiceAgentStub;
  actions: VoiceCallActions;
  scheduleSilenceCheck: ScheduleSilenceCheck;
  now?: () => number;
}

export interface VoiceEvent {
  eventType?: string;
  payload: Record<string, unknown>;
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

function ok(extra: Record<string, unknown> = {}): Response {
  return Response.json({ action: "ok", ...extra });
}

/**
 * client_state marker carried by outbound legs dialed by the DispatchHandoff
 * actor (private IVR navigation, Step 5B). Re-exported from the gateway
 * module; webhooks for such legs must be ignored: the assistant must never
 * answer or speak on them.
 */
/** True when a webhook payload belongs to an outbound (non-agent) leg. */
export function isOutboundLeg(payload: Record<string, unknown>): boolean {
  if (payload.direction === "outgoing") return true;
  try {
    const decoded = decodeClientState(payload.client_state);
    return decoded.purpose === HANDOFF_OUTBOUND_MARKER;
  } catch {
    return false;
  }
}

/**
 * Extract the destination a leg is connected to as a comparable string.
 * Call Control webhooks may deliver `to` as a plain string (E.164 or
 * `user@host`) or as an object (`{user, host, phone_number, ...}`); both
 * forms must resolve the same way.
 */
export function toDestinationText(to: unknown): string {
  if (typeof to === "string") return to;
  if (typeof to === "object" && to !== null) {
    const t = to as Record<string, unknown>;
    const user = typeof t.user === "string" ? t.user : "";
    const host = typeof t.host === "string" ? t.host : "";
    if (user || host) return host ? `${user}@${host}` : user;
    const phone = typeof t.phone_number === "string" ? t.phone_number : "";
    if (phone) return phone;
  }
  return "";
}

/**
 * True when a webhook payload belongs to the private IVR gateway: the caller
 * was transferred (or dialed) into the gateway SIP URI, so payload.to carries
 * the gateway host. Accepts the webhook `to` in both its string and object
 * forms. Only meaningful for inbound gateway legs.
 */
export function isGatewayCall(payload: Record<string, unknown>): boolean {
  return toDestinationText(payload.to).includes(GATEWAY_SIP_HOST);
}

/**
 * Owner (gateway caller leg id) from a marked outbound leg's client_state, or
 * null when the leg is not a gateway-dialed RC leg (legacy markers without an
 * owner — e.g. the old pre-bridge handoff — stay inert).
 */
export function gatewayOwnerFromClientState(payload: Record<string, unknown>): string | null {
  const decoded = decodeClientState(payload.client_state);
  if (decoded.purpose !== HANDOFF_OUTBOUND_MARKER) return null;
  const owner = decoded.gateway;
  return typeof owner === "string" && owner ? owner : null;
}

function err(step: string, status: number, error: string): Response {
  return Response.json({ action: "error", step, status, error }, { status: 200 });
}

async function recordFailure(
  deps: VoiceDeps,
  eventType: string,
  action: string,
  error: string,
): Promise<void> {
  await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action, error }).catch(() => undefined);
}

/**
 * Silence timeout (Step 5): the agent NEVER speaks a proactive reprompt.
 * In the listening phase, quiet is simply extended; a final check later hangs
 * up politely if the caller never returned. The only speech this path issues
 * is the "thinking" rescue (a stalled turn would otherwise leave dead air).
 * Runs from a delayed scheduleSilenceCheck callback, so it must not throw.
 */
export async function handleSilenceTimeout(
  callControlId: string,
  deps: VoiceDeps,
): Promise<void> {
  const now = deps.now ?? Date.now;
  try {
    const stateInfo = await deps.agent.getDebugState();
    if (stateInfo.state.phase !== "listening") {
      // A turn is being processed or a reply is playing — never interrupt it.
      // But if a turn has been "thinking" for longer than the silence budget,
      // the continuation may have died with the isolate: rescue the caller.
      if (stateInfo.state.phase === "thinking") {
        const startedAt = stateInfo.state.lastTranscriptAt ?? 0;
        if (startedAt > 0 && now() - startedAt >= SILENCE_TIMEOUT_MS) {
          await deps.agent.recordEvent({ eventType: "silence_timeout", at: now(), payloadSummary: "", action: "slow_turn_rescued" });
          await deps.agent.setPhase("listening");
          await deps.actions.speak(PROCESSING_ERROR_REPLY, "reprompt");
          deps.scheduleSilenceCheck("hangup", SILENCE_MAX_MS);
        }
      }
      return;
    }
    const listeningSince = stateInfo.state.listeningSince ?? 0;
    const elapsed = now() - listeningSince;
    if (elapsed < SILENCE_TIMEOUT_MS - 500) return;

    // Quiet: no reprompt, no interruption. The hangup check runs when the
    // total quiet budget is up (longer if the caller asked for time).
    await deps.agent.recordEvent({ eventType: "silence_timeout", at: now(), payloadSummary: "", action: "silence_quiet" });
    const allowed = stateInfo.state.callerHolding ? HOLD_SILENCE_MAX_MS : SILENCE_MAX_MS;
    deps.scheduleSilenceCheck("hangup", Math.max(1_000, allowed - elapsed));
  } catch (e: unknown) {
    await recordFailure(deps, "silence_timeout", "silence_timeout_failed", e instanceof Error ? e.message : String(e)).catch(
      () => undefined,
    );
  }
}

/**
 * Final silence: the caller never came back within the quiet budget — end the
 * call politely. Re-checks the phase and budget so the hangup never fires
 * while a turn is active or the caller resumed speaking.
 */
export async function silenceFinalHangup(deps: VoiceDeps): Promise<void> {
  try {
    const stateInfo = await deps.agent.getDebugState();
    if (stateInfo.state.phase !== "listening") return;
    const now = deps.now ?? Date.now;
    const elapsed = now() - (stateInfo.state.listeningSince ?? 0);
    const allowed = stateInfo.state.callerHolding ? HOLD_SILENCE_MAX_MS : SILENCE_MAX_MS;
    if (elapsed < allowed - 500) {
      // Caller resumed or the budget is not spent yet — check again later.
      deps.scheduleSilenceCheck("hangup", Math.max(1_000, allowed - elapsed));
      return;
    }
    await deps.agent.recordEvent({ eventType: "silence_timeout_2", at: now(), payloadSummary: "", action: "hangup" });
    await deps.actions.hangup().catch(() => undefined);
  } catch {
    // best-effort
  }
}

/** Handle one Call Control webhook event. Never throws. */
export async function handleVoiceEvent(
  callControlId: string,
  event: VoiceEvent,
  deps: VoiceDeps,
): Promise<Response> {
  const eventType = event.eventType ?? "";
  const payload = event.payload;

  try {
    switch (eventType) {
      case "call.initiated": {
        // Outbound legs (e.g. the private RC IVR leg dialed by DispatchHandoff)
        // must never be answered or greeted by the agent.
        if (isOutboundLeg(payload)) return ok({ step: "ignored_outbound_leg" });
        const from = (payload.from as string) || "unknown";
        const to = (payload.to as string) || "unknown";
        // ANSWER FIRST — the REST answer call is the critical path to un-mute
        // the caller; call-state bookkeeping must never delay it.
        const res = await deps.actions.answer();
        void deps.agent.recordStart(callControlId, from, to).catch(() => undefined);
        if (!res.ok) {
          await recordFailure(deps, eventType, "answer_failed", res.error ?? `status ${res.status}`);
          return err("answer", res.status ?? 500, res.error ?? "answer failed");
        }
        await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "answering" });
        return ok({ step: "answering" });
      }

      case "call.answered": {
        // SPEAK FIRST — the greeting command is the critical path; phase and
        // event bookkeeping run after the command is on the wire.
        if (isOutboundLeg(payload)) return ok({ step: "ignored_outbound_leg" });
        const t0 = Date.now();
        const res = await deps.actions.speak(GREETING, "greeting");
        const issuedMs = Date.now() - t0;
        void deps.agent.setPhase("greeting").catch(() => undefined);
        console.log(`[voice-timing] stage=greeting_issued ms=${issuedMs} ok=${res.ok}`);
        if (!res.ok) {
          await recordFailure(deps, eventType, "greeting_speak_failed", res.error ?? `status ${res.status}`);
          return err("greeting_speak", res.status ?? 500, res.error ?? "greeting speak failed");
        }
        void deps.agent
          .recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "greeting" })
          .catch(() => undefined);
        return ok({ step: "greeting", issuedMs });
      }

      case "call.speak.failed": {
        // TTS synthesis can fail server-side (e.g. KokoroTTS "timeout")
        // leaving the caller in silence. Retry once with a verified voice;
        // the per-call guard prevents retry loops if the fallback also fails.
        const stage = decodeClientState(payload.client_state).speak_stage as SpeakStage | undefined;
        const known = stage === "greeting" || stage === "reply" || stage === "reprompt" || stage === "ack";
        if (!known) {
          await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "ignored_speak_failed", error: `stage=${String(stage)}` });
          return ok({ step: "ignored_speak_failed", stage: String(stage) });
        }
        const mayRetry = await deps.agent.markSpeakRetried(stage);
        if (!mayRetry) {
          await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "speak_retry_exhausted", error: `stage=${String(stage)}` });
          return ok({ step: "speak_retry_exhausted", stage });
        }
        const stateInfo = await deps.agent.getDebugState();
        const text = stage === "greeting" ? GREETING : stage === "reprompt" ? PROCESSING_ERROR_REPLY : stage === "ack" ? String(stateInfo.state.lastAck ?? "") : String(stateInfo.state.lastReply ?? "");
        if (!text) {
          await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "speak_retry_no_text", error: `stage=${String(stage)}` });
          return ok({ step: "speak_retry_no_text", stage });
        }
        const res = await deps.actions.speak(text, stage, TTS_FALLBACK_VOICE);
        await deps.agent.recordEvent({
          eventType,
          at: Date.now(),
          payloadSummary: "",
          action: "speak_retried_fallback_voice",
          error: `stage=${String(stage)} ok=${res.ok}`,
        });
        if (!res.ok) {
          await recordFailure(deps, eventType, "speak_retry_failed", res.error ?? `status ${res.status}`);
          return err("speak_retry", res.status ?? 500, res.error ?? "speak retry failed");
        }
        return ok({ step: "speak_retried", stage });
      }

      case "call.speak.ended": {
        const stage = decodeClientState(payload.client_state).speak_stage as SpeakStage | undefined;
        if (stage !== "greeting" && stage !== "reply" && stage !== "reprompt" && stage !== "ack") {
          await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "ignored_speak_ended", error: `stage=${String(stage)}` });
          return ok({ step: "ignored_speak_ended", stage: String(stage) });
        }
        // Transcription runs continuously for the whole call (started once on
        // the first speak.ended) — stopping/restarting it around each reply
        // left a multi-second dead window in which caller speech was lost
        // (the silent-agent regression). Phase gating handles turn taking.
        await deps.agent.setPhase("listening");
        if (await deps.agent.markTranscriptionStarted()) {
          const res = await deps.actions.startTranscription();
          if (!res.ok) {
            await recordFailure(deps, eventType, "transcription_start_failed", res.error ?? `status ${res.status}`);
            return err("transcription_start", res.status ?? 500, res.error ?? "transcription start failed");
          }
        }
        await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "listening" });
        deps.scheduleSilenceCheck("reprompt", SILENCE_TIMEOUT_MS);
        return ok({ step: "listening", stage });
      }

      case "call.transcription": {
        return await handleTranscription(callControlId, event, deps);
      }

      case "call.hangup": {
        await deps.agent.finishCall();
        await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "hungup" });
        return ok({ step: "hungup" });
      }

      default: {
        await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "noop" });
        return ok({ step: "noop", event: eventType });
      }
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    await recordFailure(deps, eventType, "handler_error", message).catch(() => undefined);
    return err("handler", 500, message);
  }
}

async function handleTranscription(
  callControlId: string,
  event: VoiceEvent,
  deps: VoiceDeps,
): Promise<Response> {
  const payload = event.payload;
  const eventType = event.eventType ?? "call.transcription";
  const transcriptionData = (payload.transcription_data ?? {}) as {
    transcript?: string;
    is_final?: boolean;
  };
  const fragment = String(transcriptionData.transcript || "").trim();
  const stateInfo = await deps.agent.getDebugState();
  const phase = stateInfo.state.phase;

  // BARGE-IN: the caller spoke while the agent was speaking — stop TTS and
  // treat the fragment as the caller's turn, after filtering our own echo.
  // Require at least two real words so STT noise/interim fragments don't cut
  // the greeting or a reply off spuriously.
  const bargeInWorthy =
    fragment.split(/\s+/).filter((w) => /[a-z0-9]{2,}/i.test(w)).length >= 2 || fragment.length >= 8;
  if ((phase === "replying" || phase === "greeting") && fragment.length >= 5 && bargeInWorthy) {
    if (await deps.agent.isOwnSpeech(fragment)) {
      await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "barge_in_filtered_own_speech", error: fragment.slice(0, 80) });
      return ok({ step: "barge_in_filtered", phase });
    }
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "barge_in", error: `phase=${phase} ${fragment.slice(0, 80)}` });
    await deps.actions.stopSpeaking().catch(() => undefined);
    // Transcription stays running — only playback stops.
  } else if (phase !== "listening") {
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "ignored_transcription", error: `phase=${phase} ${fragment.slice(0, 80)}` });
    return ok({ step: "ignored_transcription", phase });
  }

  if (!fragment) {
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "empty_transcription" });
    return ok({ step: "empty_transcription" });
  }

  // Echo filter for the listening phase too (defensive).
  if (await deps.agent.isOwnSpeech(fragment)) {
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "filtered_own_speech", error: fragment.slice(0, 80) });
    return ok({ step: "filtered_own_speech" });
  }

  const isFinal = transcriptionData.is_final !== false;
  if (!isFinal || fragment.length < 2) {
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "transcription_accumulated", error: `is_final=${String(isFinal)} ${fragment.slice(0, 80)}` });
    return ok({ step: "transcription_accumulated" });
  }

  // Final transcript — run the turn. Transcription keeps running continuously
  // (no stop/start cycling): the old stop → 250ms wait → restart pattern cost
  // 2-4s per turn AND dropped the caller's speech whenever it landed in the
  // restart window (the repeated-flight-number bug).
  //
  // Telnyx retries webhook deliveries when responses are slow — a duplicate
  // final must never trigger a second identical turn.
  const processed = stateInfo.state.lastProcessedTurn;
  if (processed && processed.text === fragment && Date.now() - processed.at < 5000) {
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "duplicate_transcript_suppressed", error: fragment.slice(0, 80) });
    return ok({ step: "duplicate_transcript_suppressed" });
  }

  // Deepgram sometimes splits one utterance into two finals ("...88255." then
  // "One. Where's my pickup?"). If the previous final plausibly lost a trailing
  // digit, merge them so the flight reference is complete.
  const turnText = mergeSplitFlight(
    stateInfo.state.lastTranscript,
    stateInfo.state.lastTranscriptAt,
    fragment,
    Date.now(),
  );

  const tTurn = Date.now();
  const turnToken = await deps.agent.bumpTurn();
  await deps.agent.setPhase("thinking");
  await deps.agent.appendUser(turnText);

  const start = await deps.agent.respondStart();
  console.log(`[voice-timing] stage=plan_issued kind=${start.kind} ms=${Date.now() - tTurn}`);

  // Safety net: if the turn resolution dies with the isolate (or takes longer
  // than the silence budget), the caller must not sit in dead air forever.
  deps.scheduleSilenceCheck("reprompt", SILENCE_TIMEOUT_MS + 1000);

  // Deterministic reply (thanks/wait/repeat/clarify): speak it right away.
  if (start.kind === "ready") {
    const reply = start.reply ?? PROCESSING_ERROR_REPLY;
    await deps.agent.setPhase("replying");
    const res = await deps.actions.speak(reply, "reply");
    console.log(`[voice-timing] stage=speak_issued ms=${Date.now() - tTurn} ok=${res.ok}`);
    if (!res.ok) {
      await recordFailure(deps, eventType, "reply_speak_failed", res.error ?? `status ${res.status}`);
      return err("reply_speak", res.status ?? 500, res.error ?? "reply speak failed");
    }
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "replying", error: `turn=${turnText.slice(0, 80)} reply=${reply.slice(0, 80)}` });
    return ok({ step: "replying" });
  }

  // Tool-backed turn: acknowledge immediately, then resolve in the background
  // while the acknowledgment plays. The webhook response is sent NOW — slow
  // webhook responses make Telnyx retry the delivery, which duplicated events.
  if (start.kind === "ack" && start.ack) {
    const tAck = Date.now();
    void deps.agent.noteAck(start.ack).catch(() => undefined);
    const resAck = await deps.actions.speak(start.ack, "ack");
    console.log(`[voice-timing] stage=ack_issued ms=${Date.now() - tAck} total_since_stt=${Date.now() - tTurn} ok=${resAck.ok}`);
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "acknowledging", error: `turn=${turnText.slice(0, 80)} ack=${start.ack.slice(0, 60)}` });
    if (!resAck.ok) {
      await recordFailure(deps, eventType, "ack_speak_failed", resAck.error ?? `status ${resAck.status}`);
      // fall through: the final reply still speaks — the caller is never left in silence.
    } else {
      // Enable barge-in while the acknowledgment plays.
      await deps.agent.setPhase("replying");
    }
  }

  // Resolve the final reply before returning: the acknowledgment is already
  // on the wire, and the KV hot path is write-behind, so the webhook response
  // now lands in ~2-4s (below Telnyx's retry threshold) instead of the 8-10s
  // that caused duplicate deliveries.
  await finalizeTurn(deps, eventType, turnText, turnToken, start.final ?? Promise.resolve(""), tTurn);
  return ok({ step: start.kind === "ack" ? "acknowledged" : "processing" });
}

/** Resolves a deferred turn and speaks its reply — runs as a background continuation. */
async function finalizeTurn(
  deps: VoiceDeps,
  eventType: string,
  turnText: string,
  turnToken: number,
  final: Promise<string>,
  tTurn: number,
): Promise<void> {
  let reply: string;
  try {
    reply = await final;
  } catch (e: unknown) {
    reply = PROCESSING_ERROR_REPLY;
    await recordFailure(deps, eventType, "respond_failed", e instanceof Error ? e.message : String(e));
  }
  const tLlmDone = Date.now();
  console.log(`[voice-timing] stage=respond_total ms=${tLlmDone - tTurn} total_since_stt=${tLlmDone - tTurn}`);

  // Supersede guard: if the caller barged in with a new utterance while this
  // turn was resolving, drop this stale reply instead of talking over them.
  const latest = await deps.agent.getDebugState();
  if ((latest.state.turnSeq ?? 0) !== turnToken) {
    await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "reply_superseded", error: `token=${turnToken} now=${latest.state.turnSeq}` });
    return;
  }

  await deps.agent.setPhase("replying");
  const res = await deps.actions.speak(reply, "reply");
  console.log(`[voice-timing] stage=speak_issued ms=${Date.now() - tLlmDone} turn_total=${Date.now() - tTurn} ok=${res.ok}`);
  if (!res.ok) {
    await recordFailure(deps, eventType, "reply_speak_failed", res.error ?? `status ${res.status}`);
    return;
  }
  await deps.agent.recordEvent({ eventType, at: Date.now(), payloadSummary: "", action: "replying", error: `turn=${turnText.slice(0, 80)} reply=${reply.slice(0, 80)}` });
}
