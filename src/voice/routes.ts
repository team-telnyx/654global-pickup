// Voice agent HTTP routes (Step 4B): Call Control webhook, debug endpoints,
// and the bearer-protected Telnyx binding/provisioning checks.
//
// Call Control commands go over the public REST API with a TELNYX_API_KEY
// secret (the pattern the official edge voice examples use). The zero-credential
// [telnyx] binding remains as a fallback for environments without the secret
// (local dev, tests) and is used for AI Inference inside the conversation loop.

import { TTS_LANGUAGE, TTS_VOICE, TTS_VOICE_SPEED } from "./prompts.ts";
import { IVR_DESTINATION } from "./ivr-scheduler.ts";
import {
  isGatewayCall,
  gatewayOwnerFromClientState,
  handleSilenceTimeout,
  handleVoiceEvent,
  isOutboundLeg,
  silenceFinalHangup,
  type SpeakStage,
  type VoiceAgentStub,
  type VoiceCallActions,
  type VoiceDeps,
} from "./webhook.ts";
import type { GatewayActorNamespaceLike } from "./dispatch-handoff.ts";
import { callerNumberFromCustomHeaders } from "./dispatch-handoff.ts";
import { createInlineNamespace, type VoiceAgentNamespaceLike } from "./inline-agent.ts";
import { secretsMatch, type ToolEnv } from "../tools/runtime.ts";
import type { IdFromNameOptions } from "@telnyx/edge-runtime";

/** Minimal structural view of the telnyx SDK client the routes use. */
export interface TelnyxSdkLike {
  calls: {
    dial(body: Record<string, unknown>): Promise<unknown>;
    retrieveStatus?(id: string): Promise<unknown>;
    actions: {
      answer(id: string, body?: Record<string, unknown>): Promise<unknown>;
      hangup(id: string, body?: Record<string, unknown>): Promise<unknown>;
      speak(id: string, body?: Record<string, unknown>): Promise<unknown>;
      startPlayback?(id: string, body?: Record<string, unknown>): Promise<unknown>;
      stopPlayback(id: string, body?: Record<string, unknown>): Promise<unknown>;
      startTranscription(id: string, body?: Record<string, unknown>): Promise<unknown>;
      stopTranscription(id: string, body?: Record<string, unknown>): Promise<unknown>;
    };
  };
  callControlApplications: {
    list(query?: Record<string, unknown>): Promise<unknown>;
    create(body: Record<string, unknown>): Promise<unknown>;
  };
  phoneNumbers: {
    list(query?: Record<string, unknown>): Promise<unknown>;
    update(id: string, body: Record<string, unknown>): Promise<unknown>;
  };
  balance?: { retrieve(): Promise<unknown> };
}

export interface VoiceRoutesEnv extends ToolEnv {
  TELNYX?: unknown;
  TELNYX_API_KEY?: string;
  TTS_VOICE?: string;
  VOICE_AGENT?: unknown;
  VOICE_KV?: unknown;
  AI_MODEL?: string;
  DISPATCH_HANDOFF?: unknown;
  DISPATCH_GATEWAY_ENABLED?: string;
  DISPATCH_HANDOFF_CALLER_PASSTHRU?: string;
}

function requireTelnyx(env: VoiceRoutesEnv): TelnyxSdkLike {
  const client = env.TELNYX as TelnyxSdkLike | undefined;
  if (!client || !client.calls?.actions) {
    throw new Error("TELNYX binding unavailable in this environment");
  }
  return client;
}

/**
 * Voice-agent backend resolution.
 *
 * Preferred: the durable CrewPickupAgent actor (per-call snapshot storage).
 * Fallback: an inline KV-backed agent (createInlineNamespace) that keeps the
 * identical VoiceAgentStub surface but stores per-call state in KV.
 *
 * The actor service can reject method invocations when its snapshot bucket
 * cannot be written (e.g. platform storage quota). Probing once per isolate
 * lets the agent degrade cleanly without double-executing call actions: the
 * probe runs before any webhook handling for that isolate, so a given call
 * is served entirely by one backend.
 */
let voiceBackendMode: "actor" | "inline" | null = null;

function asInlineEnv(env: VoiceRoutesEnv): Parameters<typeof createInlineNamespace>[0] {
  return env as unknown as Parameters<typeof createInlineNamespace>[0];
}

async function resolveVoiceNamespace(env: VoiceRoutesEnv): Promise<VoiceAgentNamespaceLike> {
  const actorNs = env.VOICE_AGENT as VoiceAgentNamespaceLike | undefined;
  const actorAvailable = Boolean(actorNs && typeof actorNs.idFromName === "function");

  if (voiceBackendMode === "inline") {
    return createInlineNamespace(asInlineEnv(env));
  }
  if (voiceBackendMode === "actor" && actorAvailable) {
    return actorNs as VoiceAgentNamespaceLike;
  }

  // Undecided: probe the actor service once. The probe actor name is never
  // used for a real call, so its failure only informs backend selection.
  if (actorAvailable) {
    try {
      await (actorNs as VoiceAgentNamespaceLike).idFromName("__probe__").getDebugState();
      voiceBackendMode = "actor";
      return actorNs as VoiceAgentNamespaceLike;
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[voice] actor backend unavailable, using inline KV agent:", message.slice(0, 200));
      voiceBackendMode = "inline";
    }
  }
  return createInlineNamespace(asInlineEnv(env));
}

export function actorName(callControlId: string): string {
  return callControlId.replace(/[^0-9a-zA-Z.-]/g, "") || "unknown-call";
}

function encodeClientState(state: Record<string, string>): string {
  return btoa(JSON.stringify(state));
}

async function toActionResult(promise: Promise<unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await promise;
    return { ok: true };
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const TELNYX_REST_BASE = "https://api.telnyx.com/v2";

/** Resolve the Call Control API key: secret binding first, then process env. */
function resolveApiKey(env: VoiceRoutesEnv): string {
  const fromEnv = (env as { TELNYX_API_KEY?: unknown }).TELNYX_API_KEY;
  if (typeof fromEnv === "string" && fromEnv) return fromEnv;
  return typeof process !== "undefined" ? (process.env.TELNYX_API_KEY ?? "") : "";
}

/**
 * Call Control actions over the public REST API using an API key secret.
 *
 * This mirrors the official Telnyx edge voice examples (answer/speak/
 * transcription are issued with direct fetches against api.telnyx.com).
 * The [telnyx] binding's proxied command path rejects inbound call legs
 * with 90015 (Invalid Call Control ID), so the binding is only used when
 * no API key secret is configured.
 */
function createRestCallActions(apiKey: string, id: string, env: VoiceRoutesEnv): VoiceCallActions {
  const voice = env.TTS_VOICE || TTS_VOICE;
  const post = async (command: string, body: Record<string, unknown> = {}) => {
    const res = await fetch(`${TELNYX_REST_BASE}/calls/${encodeURIComponent(id)}/actions/${command}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`call_control ${command} failed: ${res.status} ${text}`);
    }
    return res.json().catch(() => ({}));
  };
  return {
    answer: () => toActionResult(post("answer")),
    hangup: () => toActionResult(post("hangup")),
    speak: (text: string, stage: SpeakStage, voiceOverride?: string) =>
      toActionResult(
        post("speak", {
          payload: text,
          voice: voiceOverride || voice,
          language: TTS_LANGUAGE,
          // Telnyx Ultra voices accept voice_speed (0.6-1.5). Hawk Auto — the
          // reference assistant — runs its voice at 0.9 for a calm, natural
          // delivery. Other providers must not receive Telnyx voice_settings.
          ...(voiceOverride ? {} : voice.startsWith("Telnyx.") ? { voice_settings: { type: "telnyx", voice_speed: TTS_VOICE_SPEED } } : {}),
          client_state: encodeClientState({ speak_stage: stage }),
          command_id: `voice-agent-${stage}-${Date.now()}`,
        }),
      ),
    stopSpeaking: () => toActionResult(post("playback_stop")),
    startTranscription: async () => {
      // Deepgram Nova-3 with domain keyterms gives far better flight-number
      // accuracy than the legacy Telnyx engine (which heard "AA2551" as
      // "to 551."). Falls back to the Telnyx engine if Deepgram is refused.
      const deepgram = await toActionResult(
        post("transcription_start", {
          transcription_tracks: "inbound",
          transcription_engine: "Deepgram",
          transcription_engine_config: {
            transcription_engine: "deepgram/nova-3",
            transcription_model: "deepgram/nova-3",
            language: "en-US",
            smart_format: true,
            interim_results: true,
            // 500ms pause-based endpointing (was 600): trims the end-of-speech
            // → final transcript delay without splitting natural phrases.
            utterance_end_ms: 500,
            keyterms: [
              "AA", "Delta", "United", "Southwest", "American Airlines",
              "Spirit", "Frontier", "JetBlue", "Alaska", "Allegiant",
              "flight", "reservation", "pickup", "driver", "hotel",
              "654Global", "crew transportation",
            ],
            keywords_boosting: { "American Airlines": 3, AA: 3, flight: 2, pickup: 2, driver: 2 },
          },
          command_id: `voice-agent-transcription-start-${Date.now()}`,
        }),
      );
      if (deepgram.ok) return deepgram;
      console.log("[voice] deepgram transcription refused, falling back to Telnyx engine:", deepgram.error);
      return toActionResult(
        post("transcription_start", {
          transcription_tracks: "inbound",
          transcription_engine: "Telnyx",
          command_id: `voice-agent-transcription-start-tx-${Date.now()}`,
        }),
      );
    },
    stopTranscription: () =>
      toActionResult(
        post("transcription_stop", {
          command_id: `voice-agent-transcription-stop-${Date.now()}`,
        }),
      ),
  };
}

/** Build webhook deps for one call: the agent stub plus Call Control actions. */
export async function buildVoiceDeps(env: VoiceRoutesEnv, callControlId: string): Promise<VoiceDeps> {
  const agent = (await resolveVoiceNamespace(env)).idFromName(actorName(callControlId)) as VoiceAgentStub;
  const apiKey = resolveApiKey(env);
  const restActions = apiKey ? createRestCallActions(apiKey, callControlId, env) : null;
  const actions = restActions ?? createBindingCallActions(env, callControlId);

  return {
    agent,
    actions,
    scheduleSilenceCheck(kind: "reprompt" | "hangup", delayMs: number) {
      setTimeout(() => {
        void (async () => {
          // Rebuild deps — the original closure's agent stub may be stale by
          // the time the timer fires.
          const later = await buildVoiceDeps(env, callControlId);
          if (kind === "hangup") {
            await silenceFinalHangup(later);
          } else {
            await handleSilenceTimeout(callControlId, later);
          }
        })().catch(() => undefined);
      }, delayMs);
    },
  };
}

/** Call Control actions via the [telnyx] binding SDK client (fallback path). */
function createBindingCallActions(env: VoiceRoutesEnv, id: string): VoiceCallActions {
  const actions = requireTelnyx(env).calls.actions;
  return {
    answer: () => toActionResult(actions.answer(id, {})),
    hangup: () => toActionResult(actions.hangup(id, {})),
    speak: (text: string, stage: SpeakStage) =>
      toActionResult(
        actions.speak(id, {
          payload: text,
          voice: TTS_VOICE,
          language: TTS_LANGUAGE,
          client_state: encodeClientState({ speak_stage: stage }),
          command_id: `voice-agent-${stage}-${Date.now()}`,
        }),
      ),
    stopSpeaking: () => toActionResult(actions.stopPlayback(id, {})),
    startTranscription: () =>
      toActionResult(
        actions.startTranscription(id, {
          transcription_tracks: "inbound",
          transcription_engine: "Telnyx",
          command_id: `voice-agent-transcription-start-${Date.now()}`,
        }),
      ),
    stopTranscription: () =>
      toActionResult(
        actions.stopTranscription(id, {
          command_id: `voice-agent-transcription-stop-${Date.now()}`,
        }),
      ),
  };
}

/** Compact a transcription payload for the debug event log. */
function compactTranscriptionSummary(payload: Record<string, unknown>): string {
  const td = (payload.transcription_data ?? {}) as {
    transcript?: string;
    is_final?: boolean;
    speech_final?: boolean;
  };
  return JSON.stringify({
    transcript: (td.transcript ?? "").slice(0, 120),
    is_final: td.is_final,
    speech_final: td.speech_final,
  });
}

/**
 * POST /webhooks/voice — Call Control webhook entrypoint.
 */
export async function handleVoiceWebhook(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json body" }, { status: 400 });
  }

  const event = (body as { data?: Record<string, unknown> })?.data ?? {};
  const eventType = event.event_type as string | undefined;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (!eventType) {
    return Response.json({ error: "no event_type in payload" }, { status: 400 });
  }

  const callControlId = payload.call_control_id as string;
  if (!callControlId) {
    return Response.json({ error: "no call_control_id in payload" }, { status: 400 });
  }

  // ── Phase B private IVR gateway (feature-gated; disabled by default) ───────
  // Gateway calls are handled entirely by the DispatchHandoff actor: the agent
  // must never greet, transcribe, or answer them. With the flag off, gateway
  // calls fall through to the regular agent flow (pre-Phase-B behavior).
  if (gatewayEnabled(env)) {
    // RC legs dialed by the gateway actor carry the marker + owner id: forward
    // their events to the owning actor instead of ignoring them.
    if (isOutboundLeg(payload)) {
      const owner = gatewayOwnerFromClientState(payload);
      if (owner) {
        await dispatchToGatewayActor(env, `handoff-${owner}`, "notifyEvent", eventType, payload);
        return Response.json({ action: "ok", step: "gateway_rc_event" });
      }
      return Response.json({ action: "ok", step: "ignored_outbound_leg" });
    }
    if (isGatewayCall(payload)) {
      return handleGatewayCallEvent(env, callControlId, eventType, payload);
    }
    // Non-gateway events keep the regular agent flow.
  }

  // Outbound legs dialed by the DispatchHandoff actor (private IVR navigation)
  // are inert here: no agent state, no answer, no greeting.
  if (isOutboundLeg(payload)) {
    return Response.json({ action: "ok", step: "ignored_outbound_leg" });
  }

  const deps = await buildVoiceDeps(env, callControlId);
  // Best-effort event log for debugging. Transcription payloads are compacted:
  // the full Call Control envelope (~1.5KB) is stored per STT event otherwise.
  const summary =
    eventType === "call.transcription"
      ? compactTranscriptionSummary(payload)
      : JSON.stringify(payload).slice(0, 500);
  await deps.agent
    .recordEvent({ eventType, at: Date.now(), payloadSummary: summary })
    .catch(() => undefined);
  // Best-effort index of active call_control_ids (KV list() is unsupported on
  // the platform, so /debug/voice/calls reads this index instead). Skipped for
  // transcription events — the index write must not run per STT token.
  if (env.VOICE_KV && eventType !== "call.transcription") {
    const kv = env.VOICE_KV as {
      get(k: string): Promise<string | null>;
      put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void>;
    };
    void (async () => {
      try {
        const raw = await kv.get(INDEX_KEY);
        const parsed = JSON.parse(raw || "[]") as string[];
        const next = parsed.filter((id) => id !== callControlId).slice(-49);
        next.push(callControlId);
        await kv.put(INDEX_KEY, JSON.stringify(next), { expirationTtl: 24 * 3600 });
      } catch {
        // index maintenance is best-effort only
      }
    })();
  }

  return handleVoiceEvent(callControlId, { eventType, payload }, deps);
}

/**
 * GET /debug/voice/calls — list recent call_control_ids from the best-effort
 * index maintained by the webhook handler (KV list() is unsupported on the
 * platform). Each entry is a live call_control_id that /debug/voice/call can read.
 */
export async function handleVoiceDebugCalls(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  const kv = env.VOICE_KV as { get(k: string): Promise<string | null> } | undefined;
  if (!kv || typeof kv.get !== "function") {
    return Response.json({ error: "KV unavailable" }, { status: 501 });
  }
  try {
    const raw = await kv.get(INDEX_KEY);
    const calls = (JSON.parse(raw || "[]") as unknown[]).filter((c): c is string => typeof c === "string");
    return Response.json({ calls });
  } catch (e: unknown) {
    return Response.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}

/** KV key holding the recent-call index. */
const INDEX_KEY = "voice/calls/index";

// ── Phase B private IVR gateway (feature-gated) ──────────────────────────────

/** Phase B flag: the gateway flow runs only when this is exactly "true". */
function gatewayEnabled(env: VoiceRoutesEnv): boolean {
  return envFlag(env, "DISPATCH_GATEWAY_ENABLED");
}

/**
 * Read a feature flag from the merged runtime environment. The deployed
 * runtime exposes toml [env_vars] via process.env, while local/test callers
 * pass flags through the handler env object — every flag check must merge
 * both (same pattern as gatewayEnabled / ivr-arm / ivr-scheduler).
 */
function envFlag(env: VoiceRoutesEnv, name: string): boolean {
  const merged = {
    ...(typeof process !== "undefined" ? (process.env as Record<string, string | undefined>) : {}),
    ...env,
  } as Record<string, unknown>;
  return merged[name] === "true";
}

/**
 * Invoke one method on the gateway actor for a call; never throws. Returns
 * whether the actor was actually reached plus, for "start", the actor's own
 * verdict ({ started, outcome }) so the route can react to a stale hand-off
 * instead of blindly falling back.
 */
async function dispatchToGatewayActor(
  env: VoiceRoutesEnv,
  actorId: string,
  method: "start" | "notifyEvent",
  eventType: string,
  payload: Record<string, unknown>,
  voice?: string,
  callerNumber?: string | null,
): Promise<{ dispatched: boolean; started: boolean; outcome: string | null }> {
  const ns = env.DISPATCH_HANDOFF as GatewayActorNamespaceLike | undefined;
  if (!ns || typeof ns.idFromName !== "function") {
    return { dispatched: false, started: false, outcome: null };
  }
  const stub = ns.idFromName(actorId);
  try {
    if (method === "start") {
      // For "start", eventType carries the gateway caller call_control_id.
      // callerNumber (when present) is the crew member's number captured from
      // the transfer's X-Caller-Number header, for verified caller-ID
      // passthrough at RC. It is sanitized by the actor before use.
      // The verdict is best-effort: a stub that resolves without a return
      // value still counts as dispatched (the call itself succeeded).
      const r = (await stub.start(eventType, voice ?? ttsVoice(env), callerNumber ?? null)) as
        | { started?: boolean; outcome?: string | null }
        | undefined;
      return { dispatched: true, started: r?.started !== false, outcome: r?.outcome ?? null };
    }
    await stub.notifyEvent(eventType, payload);
    return { dispatched: true, started: false, outcome: null };
  } catch (e: unknown) {
    console.error(
      "[dispatch-gateway] actor call failed:",
      method,
      e instanceof Error ? e.message.slice(0, 200) : String(e),
    );
    return { dispatched: false, started: false, outcome: null };
  }
}

/**
 * One inbound gateway-leg webhook event. Initiated: answer FIRST (fast path,
 * before the actor is started), then hand the call to the gateway actor. Every
 * other event is forwarded to the actor untouched. The regular agent flow is
 * never engaged for gateway calls.
 */
async function handleGatewayCallEvent(
  env: VoiceRoutesEnv,
  callControlId: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const ns = env.DISPATCH_HANDOFF as GatewayActorNamespaceLike | undefined;
  const actorReady = Boolean(ns && typeof ns.idFromName === "function");
  if (eventType === "call.initiated") {
    // Fast-path answer — the REST answer call is the critical path.
    const answered = await fastPathAnswer(env, callControlId);
    if (!answered.ok) {
      console.error("[dispatch-gateway] fast-path answer failed:", answered.error ?? `status ${answered.status}`);
    }
    // Caller-ID passthrough (flag-gated): pick the crew member's number out of
    // the transfer's custom SIP headers. Missing/invalid header → null → the
    // actor uses the fixed HANDOFF_CALLER_ID (existing behavior). The flag is
    // read from the merged runtime environment (process.env + env), matching
    // every other Phase B flag — the deployed runtime delivers toml env_vars
    // via process.env, so env-only reads silently miss it.
    const callerNumber = envFlag(env, "DISPATCH_HANDOFF_CALLER_PASSTHRU")
      ? callerNumberFromCustomHeaders(payload)
      : null;
    const result = actorReady
      ? await dispatchToGatewayActor(env, `handoff-${callControlId}`, "start", callControlId, payload, ttsVoice(env), callerNumber)
      : { dispatched: false, started: false, outcome: null };
    if (!result.dispatched) {
      // Misconfiguration or actor failure: never strand the caller on a dead
      // gateway leg — transfer straight to the plain IVR (manual press 2).
      await gatewayDirectFallback(env, callControlId);
      return Response.json({ action: "ok", step: "gateway_fallback_transfer" });
    }
    // The actor ran. Whether it started the hand-off, found it already
    // underway (redelivery), or settled a stale leg as dead is the actor's
    // decision — the route never takes a second fallback action on top of it.
    // (A route-level fallback here is what let stale redeliveries duplicate
    // RC dials before this fix.)
    return Response.json({ action: "ok", step: "gateway_started" });
  }
  const forwarded = actorReady
    ? (await dispatchToGatewayActor(env, `handoff-${callControlId}`, "notifyEvent", eventType, payload)).dispatched
    : false;
  return Response.json({ action: "ok", step: forwarded ? "gateway_event" : "gateway_no_actor" });
}

function ttsVoice(env: VoiceRoutesEnv): string {
  return env.TTS_VOICE || TTS_VOICE;
}

/** REST fast-path answer for the gateway inbound leg. */
async function fastPathAnswer(
  env: VoiceRoutesEnv,
  callControlId: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const apiKey = resolveApiKey(env);
  if (!apiKey) return { ok: false, error: "no_api_key" };
  try {
    const res = await fetch(`${TELNYX_REST_BASE}/calls/${encodeURIComponent(callControlId)}/actions/answer`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      // Deterministic command_id: a redelivered call.initiated re-issues the
      // same answer command, which Telnyx dedupes instead of answering twice.
      body: JSON.stringify({ command_id: `handoff-answer-${callControlId}` }),
    });
    return res.ok
      ? { ok: true }
      : { ok: false, status: res.status, error: (await res.text().catch(() => "")).slice(0, 200) };
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Fallback used only when the gateway actor cannot run: Call-Control transfer
 * the caller to the dispatch IVR (manual press 2). Never depends on the
 * assistant and never hangs up on the caller.
 */
async function gatewayDirectFallback(env: VoiceRoutesEnv, callControlId: string): Promise<void> {
  const apiKey = resolveApiKey(env);
  if (!apiKey) {
    console.error("[dispatch-gateway] cannot run direct fallback: no API key");
    return;
  }
  try {
    const res = await fetch(`${TELNYX_REST_BASE}/calls/${encodeURIComponent(callControlId)}/actions/transfer`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: IVR_DESTINATION, command_id: `handoff-fallback-${callControlId}` }),
    });
    if (!res.ok) {
      console.error(
        "[dispatch-gateway] direct fallback transfer failed:",
        res.status,
        (await res.text().catch(() => "")).slice(0, 200),
      );
    }
  } catch (e: unknown) {
    console.error("[dispatch-gateway] direct fallback transfer error:", e instanceof Error ? e.message : String(e));
  }
}

/**
 * POST /debug/voice/probe — bearer-protected diagnostics for the [telnyx]
 * binding's Call Control command path. Body:
 *   { call_control_id: string }
 * Runs retrieveStatus (GET /calls/{id}) through the binding and returns the
 * error verbatim, so binding-vs-API discrepancies are visible.
 */
export async function handleVoiceProbe(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  const authError = authorizeBearer(req, env);
  if (authError) return authError;
  const client = requireTelnyx(env);
  let body: Record<string, unknown> = {};
  try {
    body = ((await req.json()) ?? {}) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const callControlId = typeof body.call_control_id === "string" ? body.call_control_id : "";
  if (!callControlId) {
    return Response.json({ error: "call_control_id field is required" }, { status: 400 });
  }
  const out: Record<string, unknown> = { callControlId, variants: {} as Record<string, unknown> };
  const variants = out.variants as Record<string, unknown>;
  const rawClient = client as unknown as {
    get?: (path: string, opts?: Record<string, unknown>) => Promise<unknown>;
    post?: (path: string, opts?: Record<string, unknown>) => Promise<unknown>;
  };
  const tryRun = async (name: string, fn: () => Promise<unknown>) => {
    try {
      const r = await fn();
      variants[name] = { ok: true, data: r };
    } catch (e) {
      variants[name] = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
  // 1. Standard SDK method with the id as received.
  await tryRun("sdkRawId", () => client.calls.retrieveStatus?.(callControlId) ?? Promise.reject(new Error("n/a")));
  // 2. Generic GET with raw colon in the path.
  await tryRun("getRawColon", () =>
    rawClient.get?.(`/calls/${callControlId}`) ?? Promise.reject(new Error("n/a")),
  );
  // 3. Generic GET with pre-encoded colon.
  await tryRun("getEncodedColon", () =>
    rawClient.get?.(`/calls/${callControlId.replace(":", "%3A")}`) ?? Promise.reject(new Error("n/a")),
  );
  // 4. Generic POST answer with raw colon (on a dead call → expect 90018 if unmangled).
  await tryRun("postAnswerRawColon", () =>
    rawClient.post?.(`/calls/${callControlId}/actions/answer`, { body: {} }) ??
    Promise.reject(new Error("n/a")),
  );
  // 5. Generic POST answer with pre-encoded colon.
  await tryRun("postAnswerEncodedColon", () =>
    rawClient.post?.(`/calls/${callControlId.replace(":", "%3A")}/actions/answer`, { body: {} }) ??
    Promise.reject(new Error("n/a")),
  );
  return Response.json(out);
}

/**
 * GET /debug/voice/call?call_control_id=... — durable call state + history.
 */
export async function handleVoiceDebugCall(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  const url = new URL(req.url);
  const callControlId = url.searchParams.get("call_control_id");
  if (!callControlId) {
    return Response.json({ error: "call_control_id query param is required" }, { status: 400 });
  }
  const stub = (await resolveVoiceNamespace(env)).idFromName(actorName(callControlId)) as VoiceAgentStub;
  try {
    return Response.json(await stub.getDebugState());
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "failed to get state";
    return Response.json({ error: message }, { status: 500 });
  }
}

/**
 * POST /debug/voice/turn — text-in simulation of one caller turn against the
 * live LLM + tools (no phone call needed):
 *   {"call_control_id": "...", "message": "AA639"}
 */
export async function handleVoiceDebugTurn(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json body" }, { status: 400 });
  }
  const parsed = (body ?? {}) as { call_control_id?: string; message?: string };
  if (!parsed.message) {
    return Response.json({ error: "message field is required" }, { status: 400 });
  }
  const callControlId = parsed.call_control_id || "text-sim-turn";
  const stub = (await resolveVoiceNamespace(env)).idFromName(actorName(callControlId)) as VoiceAgentStub;
  try {
    await stub.appendUser(parsed.message);
    const reply = await stub.respond();
    return Response.json({ reply });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "turn failed";
    return Response.json({ error: message }, { status: 500 });
  }
}

/**
 * GET /debug/telnyx-status (bearer) — read-only check of the zero-credential
 * [telnyx] binding: balance + phone numbers. Never returns secrets.
 */
export async function handleTelnyxStatus(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  const authError = authorizeBearer(req, env);
  if (authError) return authError;
  const client = requireTelnyx(env);
  const out: Record<string, unknown> = { binding: "ok" };
  try {
    if (client.balance?.retrieve) {
      const balance = (await client.balance.retrieve()) as { data?: unknown };
      out.balance = balance?.data ?? balance;
    }
  } catch (e: unknown) {
    out.balance = { error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const numbers = (await client.phoneNumbers.list()) as {
      data?: Array<Record<string, unknown>>;
    };
    out.phoneNumbers = (numbers?.data ?? []).map((n) => ({
      id: n.id ?? null,
      phoneNumber: typeof n.phone_number === "string" ? maskNumber(n.phone_number) : null,
      connectionId: n.connection_id ?? null,
      status: n.status ?? null,
    }));
  } catch (e: unknown) {
    out.phoneNumbers = { error: e instanceof Error ? e.message : String(e) };
  }
  return Response.json(out);
}

/**
 * POST /admin/voice/provision (bearer) — create or reuse a Call Control
 * application whose webhook points at this function, and attach a phone
 * number. Body (all optional):
 *   { webhook_url?, connection_name?, phone_number? (E.164), assign: bool }
 */
export async function handleVoiceProvision(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  const authError = authorizeBearer(req, env);
  if (authError) return authError;
  const client = requireTelnyx(env);

  let body: Record<string, unknown> = {};
  try {
    body = ((await req.json()) ?? {}) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const url = new URL(req.url);
  const webhookUrl =
    (typeof body.webhook_url === "string" && body.webhook_url) ||
    `${url.origin}/webhooks/voice`;
  const connectionName =
    (typeof body.connection_name === "string" && body.connection_name) ||
    "654global-voice-agent-test";

  // 1. Reuse an existing application pointing at this webhook, else create one.
  let application: Record<string, unknown> | undefined;
  let appMode = "reused";
  try {
    const existing = (await client.callControlApplications.list()) as {
      data?: Array<Record<string, unknown>>;
    };
    application = (existing?.data ?? []).find(
      (a) => a.webhook_event_url === webhookUrl && a.application_name === connectionName,
    );
  } catch {
    application = undefined;
  }
  if (!application) {
    appMode = "created";
    const created = (await client.callControlApplications.create({
      application_name: connectionName,
      webhook_event_url: webhookUrl,
      webhook_api_version: "2",
      active: true,
      first_command_timeout: true,
      first_command_timeout_secs: 15,
      webhook_timeout_secs: 15,
    })) as { data?: Record<string, unknown> };
    application = created?.data ?? created;
  }

  // 2. Attach a phone number (explicit or the first unassigned one).
  const assign = body.assign === undefined ? true : body.assign !== false;
  let phoneNumber: Record<string, unknown> | undefined;
  let numberMode: string | undefined;
  if (assign) {
    const numbers = (await client.phoneNumbers.list()) as {
      data?: Array<Record<string, unknown>>;
    };
    const wanted = typeof body.phone_number === "string" ? body.phone_number : undefined;
    const found = (numbers?.data ?? []).find(
      (n) =>
        wanted === undefined ||
        n.phone_number === wanted ||
        (typeof n.phone_number === "string" &&
          typeof wanted === "string" &&
          n.phone_number.endsWith(wanted.replace(/^\+/, ""))),
    );
    if (!found) {
      return Response.json(
        { error: `no matching phone number${wanted ? ` for ${maskNumber(wanted)}` : ""}` },
        { status: 404 },
      );
    }
    const updated = (await client.phoneNumbers.update(String(found.id), {
      connection_id: application?.id,
    })) as { data?: Record<string, unknown> };
    phoneNumber = updated?.data ?? updated;
    numberMode = found.connection_id ? "reassigned" : "assigned";
  }

  return Response.json({
    application: {
      id: application?.id ?? null,
      name: application?.application_name ?? connectionName,
      webhookEventUrl: application?.webhook_event_url ?? webhookUrl,
      mode: appMode,
    },
    phoneNumber: phoneNumber
      ? {
          id: phoneNumber.id ?? null,
          number: typeof phoneNumber.phone_number === "string" ? phoneNumber.phone_number : null,
          connectionId: phoneNumber.connection_id ?? null,
          mode: numberMode ?? null,
        }
      : null,
  });
}

/**
 * POST /admin/voice/dial (bearer) — smoke-test dialer: makes an outbound call
 * FROM the test number TO the voice agent's own number so the full loop
 (answer → greeting → transcription → hangup) can be exercised on-net.
 */
export async function handleVoiceDial(req: Request, env: VoiceRoutesEnv): Promise<Response> {
  const authError = authorizeBearer(req, env);
  if (authError) return authError;
  const client = requireTelnyx(env);
  const url = new URL(req.url);

  let body: Record<string, unknown> = {};
  try {
    body = ((await req.json()) ?? {}) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const to = typeof body.to === "string" ? body.to : undefined;
  if (!to) return Response.json({ error: "to field is required (E.164)" }, { status: 400 });

  // The connection to dial with: explicit connection_id, or look up the app.
  let connectionId = typeof body.connection_id === "string" ? body.connection_id : undefined;
  if (!connectionId) {
    const webhookUrl = `${url.origin}/webhooks/voice`;
    const existing = (await client.callControlApplications.list()) as {
      data?: Array<Record<string, unknown>>;
    };
    connectionId = (existing?.data ?? []).find(
      (a) => typeof a.webhook_event_url === "string" && a.webhook_event_url.startsWith(webhookUrl),
    )?.id as string | undefined;
  }
  if (!connectionId) {
    return Response.json({ error: "no call control application found for this function; run provision first" }, { status: 404 });
  }

  const from = typeof body.from === "string" ? body.from : undefined;
  try {
    const dial = (await client.calls.dial({
      connection_id: connectionId,
      to,
      ...(from ? { from: from } : {}),
      ...(from ? { timeout_secs: 30 } : {}),
      ...(from ? { webhooks: { url: `${url.origin}/webhooks/voice` } } : {}),
    })) as { data?: Record<string, unknown> };
    return Response.json({
      call: dial?.data ?? dial,
      connectionId,
      webhookUrl: `${url.origin}/webhooks/voice`,
    });
  } catch (e: unknown) {
    return Response.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}

function authorizeBearer(req: Request, env: VoiceRoutesEnv): Response | undefined {
  const header = req.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : undefined;
  const merged = { ...(typeof process !== "undefined" ? process.env : {}), ...env };
  const expected = (merged.TOOLS_AUTH_SECRET as string | undefined) ?? "";
  if (!secretsMatch(provided, expected)) {
    return Response.json(
      { error: { code: "unauthorized", message: "missing or invalid bearer token" } },
      { status: 401 },
    );
  }
  return undefined;
}

function maskNumber(number: string): string {
  const digits = number.replace(/\D/g, "");
  return `***${digits.slice(-4)}`;
}
