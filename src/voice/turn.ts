// Voice turn engine (Step 4B latency + conversation-intelligence fix).
//
// Instead of sending every utterance through a multi-round LLM tool loop
// (which produced 5-9s response times and repeated questions), this engine:
//   1. extracts flight/airline references deterministically (offline, <1ms),
//   2. reuses per-call state so nothing is ever asked twice,
//   3. executes the single required tool directly, then
//   4. makes ONE LLM call only to phrase the spoken reply.
// Pure clarification prompts ("which airline?") skip the LLM entirely.
//
// All spoken facts still come from the real Moovex/iCabbi tools — the fast
// paths never invent data; they only change who computes the words.

import {
  FALLBACK_REPLY,
  PROCESSING_ERROR_REPLY,
  SYSTEM_PROMPT,
} from "./prompts.ts";
import { runConversationTurn, type ChatMessage, type LlmCall } from "./conversation.ts";
import type { ToolRuntime } from "../tools/types.ts";
import {
  composeFlightNumber,
  extractFlightRef,
  extractPickupType,
  type FlightRef,
} from "./flight.ts";
import { executeVoiceTool } from "./tools.ts";

/** What the caller has already provided and must never be asked again. */
export interface CollectedFlight {
  airlineCode?: string;
  flightNumber?: string;
}

/** A reservation the tools have confirmed for this call. */
export interface ResolvedTrip {
  reservationId?: string;
  tripId?: string;
  flightNumber?: string;
  pickupLocation?: string;
  dropoffLocation?: string;
  scheduledPickupTime?: string;
  bookingStatus?: string;
  pickupType?: string;
}

export interface TurnState {
  collectedFlight?: CollectedFlight;
  /** We already asked which airline — never ask again without new info. */
  askedAirline?: boolean;
  /** We already asked the caller to repeat the full flight number. */
  askedRepeat?: boolean;
  resolvedTrip?: ResolvedTrip;
  /** The composed flight number last searched, so we don't re-search it. */
  searchedFlight?: string;
  pendingQuestion?: "airline" | "repeat" | "clarify";
  /** Last spoken acknowledgment, so fast paths vary their phrasing. */
  lastAck?: string;
  /** Turn sequence token (mirrors CallState.turnSeq for ack rotation). */
  turnSeq?: number;
  /** Caller asked for time ("hold on") — silence window extends once. */
  callerHolding?: boolean;
}

export interface TimingEntry {
  stage: string;
  ms: number;
}

export interface AgentTurnResult {
  reply: string;
  toolCallsMade: string[];
  roundsUsed: number;
  state: TurnState;
  timings: TimingEntry[];
}

const STATUS_WORDS = /\b(where|status|driver|pickup|pick up|picking me up|on (?:its |the )?way|eta|late|cancelled|canceled|running)\b/i;
const INSTRUCTION_WORDS = /\b(instructions|meet|meeting|where (?:do|should) i|gate|curbside|terminal|luggage|baggage)\b/i;

function timed(t0: number, stage: string, timings: TimingEntry[]): void {
  timings.push({ stage, ms: Date.now() - t0 });
}

/** Compact, caller-safe digest of a tool result for the phrasing LLM call. */
export function buildDigest(toolName: string, body: unknown): string {
  const b = (body ?? {}) as Record<string, unknown>;
  if (toolName === "find_crew_trip") {
    const status = String(b.status ?? "unknown");
    if (b.requiresClarification === true || status === "multiple_matches") {
      const cands = (Array.isArray(b.candidates) ? b.candidates : []) as Array<Record<string, unknown>>;
      const lines = cands.map((c, i) => {
        const pickup = c.pickupLocation ? String(c.pickupLocation) : "pickup location not listed";
        const time = c.scheduledPickupTime ? ` at ${String(c.scheduledPickupTime)}` : "";
        const dropoff = c.dropoffLocation ? `, destination: ${String(c.dropoffLocation)}` : "";
        return `${i + 1}. ${pickup}${time}${dropoff}`;
      });
      return [
        `find_crew_trip found ${cands.length} trip(s) for flight ${String(b.flightNumber ?? "")}. Ask the caller ONE clarifying question. The verified candidates are:`,
        ...lines,
        "Rules: name each option using ONLY these verified details; never give two options the same description; if two trips share all of the same details, do not invent differences — ask the caller for another identifying detail (such as the pickup time or their destination) instead.",
      ].join("\n");
    }
    return `find_crew_trip (${status}) for flight ${String(b.flightNumber ?? "")}: ${JSON.stringify({
      reservationId: b.reservationId,
      tripId: b.tripId,
      scheduledPickupTime: b.scheduledPickupTime,
      pickupLocation: b.pickupLocation,
      dropoffLocation: b.dropoffLocation,
    })}`;
  }
  if (toolName === "get_trip_status") {
    return `get_trip_status: ${JSON.stringify({
      status: b.status,
      bookingStatus: b.bookingStatus,
      driverAssigned: (b.driver as { assigned?: unknown } | undefined)?.assigned,
      vehicle: b.vehicle,
      eta: b.eta,
      etaStatus: b.etaStatus,
      requiresHumanAssistance: b.requiresHumanAssistance,
    })}`;
  }
  return `${toolName}: ${JSON.stringify(b).slice(0, 600)}`;
}

interface ToolCallOutcome {
  toolName: string;
  ok: boolean;
  body: unknown;
}

async function runTool(
  toolName: string,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolCallOutcome> {
  const result = await executeVoiceTool(toolName, JSON.stringify(args), runtime);
  if (!result) return { toolName, ok: false, body: { error: { code: "unknown_tool" } } };
  return { toolName, ok: !result.isError, body: result.body };
}

/**
 * One LLM call to phrase the spoken reply given authoritative tool data.
 * Returns null if the LLM fails — callers use their deterministic fallback.
 */
async function phraseReply(
  history: ChatMessage[],
  digest: string,
  llmCall: LlmCall,
): Promise<string | null> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        SYSTEM_PROMPT +
        "\n\nA live tool result for the caller's question is provided in the final system message. Use ONLY that data (plus the conversation). Reply with ONE short, natural spoken sentence — calm and professional. If the data is missing, say so plainly — never invent details.",
    },
    ...history.slice(-6),
    {
      role: "system",
      content: `LIVE TOOL RESULT (authoritative):\n${digest}`,
    },
  ];
  try {
    const result = await llmCall(messages, []);
    const text = (result.content || "").trim();
    return text || null;
  } catch {
    return null;
  }
}

/** Merge a newly heard flight reference into the collected state. */
export function mergeFlightRef(state: TurnState, ref: FlightRef | null): TurnState {
  if (!ref) return state;
  const collected: CollectedFlight = { ...(state.collectedFlight ?? {}) };
  if (ref.airlineCode) collected.airlineCode = ref.airlineCode;
  if (ref.flightNumber) {
    // A new full flight number supersedes a partial one.
    if (!collected.flightNumber || collected.flightNumber !== ref.flightNumber) {
      collected.flightNumber = ref.flightNumber;
      state.resolvedTrip = ref.airlineCode ? undefined : state.resolvedTrip;
      if (ref.airlineCode) state.searchedFlight = undefined;
    }
  }
  state.collectedFlight = collected;
  return state;
}

/** Deterministic reply when the airline is the missing piece. */
function airlineQuestionReply(flightNumber: string): string {
  return `Got it, flight ${flightNumber}. Which airline is that with?`;
}

/** Deterministic reply when we have already asked for the airline once. */
function repeatQuestionReply(flightNumber: string | undefined): string {
  return flightNumber
    ? `I couldn't find a reservation for flight ${flightNumber}. Could you say the full flight number with the airline, like American Airlines 2551?`
    : "Could you give me your full flight number, with the airline — for example, American Airlines 2551?";
}

// ── Step 5: natural conversation (de-scripted) ───────────────────────────────
//
// Ordinary chatter (thanks / wait / repeat / unsure / no-flight questions) is
// now handled by the LLM with the call history — no canned replies. The one
// deterministic behavior kept is "hold on": the caller asking for time extends
// the silent window (business rule), while the LLM phrases the reply.

/** "Wait for me" signals — only used to extend the silence window, never to
 *  script a reply. */
const WAIT_RE = /\b(?:hold on|hold up|one moment|one sec|just a sec|give me a sec|hang on|let me check|let me see|let me find|bear with me|just a moment|just a minute|give me a moment|one second|wait)\b/i;
const CORRECTION_RE = /\b(?:actually|correction|not\b|i meant)\b/i;

const ACK_PHRASES = [
  "Let me check on that.",
  "One moment while I look that up.",
  "Sure, let me pull that up.",
  "One second, checking now.",
];

/** Pick a phrase from a pool, never repeating the last one spoken. */
function pickVaried(pool: string[], last?: string): string {
  const choices = pool.filter((p) => p !== last);
  return choices[Math.floor(Math.random() * choices.length)];
}

/** Spell an airline code the way TTS should read it: "AA" → "A A". */
export function spelledCode(code: string): string {
  return code.split("").join(" ");
}

/**
 * Deterministic classification of one utterance, before any tool runs.
 * Returns either a ready-to-speak reply (no LLM, no tool) or — for tool-backed
 * turns — an immediate acknowledgment plus a deferred continuation that
 * resolves with the final reply once tools and the LLM are done.
 */
export interface TurnPlan {
  kind: "ready" | "ack" | "direct";
  /** For "ready": the reply to speak immediately. */
  readyReply?: string;
  /** For "ack": a short natural acknowledgment to speak while tools run. */
  ack?: string;
  /** Executes the rest of the turn (tools + LLM) and resolves the final reply. */
  run: () => Promise<AgentTurnResult>;
}

function readyPlan(reply: string, state: TurnState, extractMs: number): TurnPlan {
  return {
    kind: "ready",
    readyReply: reply,
    run: () =>
      Promise.resolve({
        reply,
        toolCallsMade: [],
        roundsUsed: 0,
        state,
        timings: [
          { stage: "extract", ms: extractMs },
          { stage: "total", ms: extractMs },
        ],
      }),
  };
}

/** True when the utterance is purely a "wait for me" signal. */
export function isWaitRequest(userText: string): boolean {
  return WAIT_RE.test(userText);
}

/** Shared intent predicates (single source of truth for plan + execution). */
function searchIntent(
  composed: string | undefined,
  state: TurnState,
  ref: FlightRef | null,
  pickupType: "airport" | "hotel" | null | undefined,
  userText: string,
): boolean {
  if (!composed || !/\d/.test(composed)) return false;
  const flightish = ref !== null;
  const tripQuestion = STATUS_WORDS.test(userText);
  return (state.searchedFlight !== composed || pickupType !== undefined) && (flightish || tripQuestion);
}

function clarifyIntent(
  state: TurnState,
  pickupType: "airport" | "hotel" | null | undefined,
  userText: string,
): boolean {
  return state.pendingQuestion === "clarify" && (pickupType !== undefined || /airport|hotel/i.test(userText));
}

function knownTripStatusIntent(state: TurnState, userText: string): boolean {
  const trip = state.resolvedTrip;
  return !!trip && !!(trip.reservationId || trip.tripId) && STATUS_WORDS.test(userText);
}

function instructionsIntent(userText: string): string | null {
  if (!INSTRUCTION_WORDS.test(userText)) return null;
  const m = /\b(clt|ord|dfw|atl|lga|jfk|ewr|sfo|lax|den|mia|sea|bos|iah|phx|mco|las|dtw|msp|phl|slc|san|bwi|dca|iad)\b/i.exec(userText);
  return m ? m[1].toUpperCase() : null;
}

export function planAgentTurn(
  userText: string,
  initialState: TurnState,
  history: ChatMessage[],
  llmCall: LlmCall,
  runtime: ToolRuntime,
): TurnPlan {
  const tExtract = Date.now();
  const state: TurnState = { ...initialState };
  const ref = extractFlightRef(userText);
  const pickupType = extractPickupType(userText) ?? undefined;
  mergeFlightRef(state, ref);
  const extractMs = Date.now() - tExtract;

  const collected = state.collectedFlight ?? {};
  const composed = composeFlightNumber({ ...collected });

  // 1. Ordinary chatter — thanks / repeat / unsure / hold-on — is left to the
  //    LLM (with the call history) so it phrases replies naturally, the way a
  //    human receptionist would. The only deterministic behavior kept is the
  //    "hold on" business rule: it extends the silent window, while the LLM
  //    still supplies the spoken words.
  if (ref === null && !STATUS_WORDS.test(userText) && WAIT_RE.test(userText)) {
    state.callerHolding = true;
    return { kind: "direct", run: () => executeTurn(userText, state, history, llmCall, runtime) };
  }

  // 2. A bare flight number with no airline yet, never asked before: ask once,
  //    deterministically, without calling any tool.
  if (collected.flightNumber && !collected.airlineCode && !state.askedAirline) {
    state.askedAirline = true;
    state.pendingQuestion = "airline";
    return readyPlan(airlineQuestionReply(collected.flightNumber), state, extractMs);
  }

  // 3. The caller answered the airline question with just the airline name:
  //    acknowledge it and ask once more for the flight number itself.
  if (collected.airlineCode && !collected.flightNumber && state.pendingQuestion === "airline") {
    state.pendingQuestion = undefined;
    return readyPlan(
      `Got it, ${spelledCode(collected.airlineCode)} — and what's the flight number?`,
      state,
      extractMs,
    );
  }

  // 4. A trip-status question with no flight info at all: the LLM answers
  //    naturally from the conversation (asking for the flight if needed).
  //    (Step 5 removed the canned "which flight?" replies.)

  // 5. Tool-backed turns: speak an acknowledgment immediately; the tools and
  //    the phrasing LLM resolve while it plays.
  const wantsSearch = searchIntent(composed, state, ref, pickupType, userText);
  const wantsClarify = clarifyIntent(state, pickupType, userText) && composed !== undefined;
  const statusIntent = knownTripStatusIntent(state, userText);
  const instructionsCode = instructionsIntent(userText);
  if (wantsSearch || wantsClarify || statusIntent || instructionsCode) {
    // A correction deserves an acknowledgment that echoes the corrected number.
    const ack = ref?.airlineCode && ref?.flightNumber && CORRECTION_RE.test(userText) && state.searchedFlight !== composed
      ? `Got it — checking ${spelledCode(ref.airlineCode)} ${ref.flightNumber.split("").join(" ")} now.`
      : pickVaried(ACK_PHRASES, state.lastAck);
    state.lastAck = ack;
    return { kind: "ack", ack, run: () => executeTurn(userText, state, history, llmCall, runtime) };
  }

  // 6. Everything else: the full pipeline without an acknowledgment.
  return { kind: "direct", run: () => executeTurn(userText, state, history, llmCall, runtime) };
}

/**
 * What the webhook should do with a planned turn:
 * - "ready": speak `reply` immediately (deterministic — no tool, no LLM).
 * - "ack": speak `ack` now; `final` resolves with the eventual reply once the
 *   tools + LLM finish, so it can be spoken right after.
 * - "direct": no acknowledgment; `final` resolves with the reply to speak.
 */
export interface AgentTurnStart {
  kind: "ready" | "ack" | "direct";
  reply?: string;
  ack?: string;
  final: Promise<string>;
}

/** Run one full conversation turn with the fast-path engine. */
export async function runAgentTurn(
  userText: string,
  initialState: TurnState,
  history: ChatMessage[],
  llmCall: LlmCall,
  runtime: ToolRuntime,
): Promise<AgentTurnResult> {
  return planAgentTurn(userText, initialState, history, llmCall, runtime).run();
}

/**
 * Executes the tool pipeline after planAgentTurn has already classified the
 * utterance and merged any flight reference into state. Runs the single
 * required tool directly, then one LLM call to phrase the reply.
 */
async function executeTurn(
  userText: string,
  state: TurnState,
  history: ChatMessage[],
  llmCall: LlmCall,
  runtime: ToolRuntime,
): Promise<AgentTurnResult> {
  const tStart = Date.now();
  const timings: TimingEntry[] = [];
  const toolCallsMade: string[] = [];
  let roundsUsed = 0;

  const collected = state.collectedFlight ?? {};
  const composed = composeFlightNumber({ ...collected });
  // Cheap re-derivation (<1ms) keeps the intent predicates in sync with the plan.
  const ref = extractFlightRef(userText);
  const pickupType = extractPickupType(userText) ?? undefined;

  // Fast path A: full flight reference -> search the real reservation now.
  const wantsSearch = searchIntent(composed, state, ref, pickupType, userText);
  const wantsClarifyAnswer = clarifyIntent(state, pickupType, userText);

  if ((wantsSearch || wantsClarifyAnswer) && composed) {
    const tTool = Date.now();
    const args: Record<string, unknown> = { flightNumber: composed };
    if (pickupType) args.pickupType = pickupType;
    else if (wantsClarifyAnswer) args.pickupType = /airport/i.test(userText) ? "airport" : "hotel";
    const dateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(userText);
    if (dateMatch) args.pickupDate = dateMatch[1];
    const outcome = await runTool("find_crew_trip", args, runtime);
    toolCallsMade.push("find_crew_trip");
    timed(tTool, "tool:find_crew_trip", timings);
    state.searchedFlight = composed;
    roundsUsed = 1;

    const body = (outcome.body ?? {}) as Record<string, unknown>;
    const status = String(body.status ?? "");

    if (status === "multiple_matches" || body.requiresClarification === true) {
      state.pendingQuestion = "clarify";
      state.resolvedTrip = undefined;
      const digest = buildDigest("find_crew_trip", outcome.body);
      const reply =
        (await phraseReply(history, digest, llmCall)) ??
        String((body as { clarificationQuestion?: string }).clarificationQuestion ?? FALLBACK_REPLY);
      timings.push({ stage: "total", ms: Date.now() - tStart });
      return { reply, toolCallsMade, roundsUsed, state, timings };
    }

    if (status === "not_found") {
      // Missing airline -> ask once. Already asked -> suggest dispatch once.
      if (!collected.airlineCode && !state.askedRepeat) {
        state.askedAirline = true;
        state.pendingQuestion = "airline";
        timings.push({ stage: "total", ms: Date.now() - tStart });
        return { reply: repeatQuestionReply(collected.flightNumber), toolCallsMade, roundsUsed, state, timings };
      }
      if (!state.askedRepeat) {
        state.askedRepeat = true;
        state.pendingQuestion = "repeat";
        timings.push({ stage: "total", ms: Date.now() - tStart });
        return {
          reply:
            "I couldn't find that reservation under that flight number. Double-check your trip in your crew app, or call dispatch and they can look it up manually. Anything else I can check?",
          toolCallsMade,
          roundsUsed,
          state,
          timings,
        };
      }
      // Fall through to the LLM loop for anything more nuanced.
    } else if (status === "error") {
      timings.push({ stage: "total", ms: Date.now() - tStart });
      return { reply: PROCESSING_ERROR_REPLY, toolCallsMade, roundsUsed, state, timings };
    } else if (status === "found") {
      state.pendingQuestion = undefined;
      state.resolvedTrip = {
        reservationId: typeof body.reservationId === "string" ? body.reservationId : undefined,
        tripId: typeof body.tripId === "string" ? body.tripId : undefined,
        flightNumber: composed,
        pickupLocation: typeof body.pickupLocation === "string" ? body.pickupLocation : undefined,
        dropoffLocation: typeof body.dropoffLocation === "string" ? body.dropoffLocation : undefined,
        scheduledPickupTime: typeof body.scheduledPickupTime === "string" ? body.scheduledPickupTime : undefined,
        bookingStatus: typeof body.bookingStatus === "string" ? body.bookingStatus : undefined,
        pickupType,
      };
      const digest = buildDigest("find_crew_trip", outcome.body);
      const reply = (await phraseReply(history, digest, llmCall)) ?? FALLBACK_REPLY;
      timings.push({ stage: "total", ms: Date.now() - tStart });
      return { reply, toolCallsMade, roundsUsed, state, timings };
    }
  }

  // Fast path C: known trip + caller asking about it -> live status directly.
  if (knownTripStatusIntent(state, userText)) {
    const trip = state.resolvedTrip!;
    const idArgs = trip.reservationId ? { reservationId: trip.reservationId } : { tripId: trip.tripId };
    const tTool = Date.now();
    const outcome = await runTool("get_trip_status", idArgs, runtime);
    toolCallsMade.push("get_trip_status");
    timed(tTool, "tool:get_trip_status", timings);
    roundsUsed = 1;
    const digest = buildDigest("get_trip_status", outcome.body);
    const reply = (await phraseReply(history, digest, llmCall)) ?? FALLBACK_REPLY;
    timings.push({ stage: "total", ms: Date.now() - tStart });
    return { reply, toolCallsMade, roundsUsed, state, timings };
  }

  // Fast path D: pickup instructions when an airport code is present.
  const airportCode = instructionsIntent(userText);
  if (airportCode) {
    const tTool = Date.now();
    const outcome = await runTool("get_pickup_instructions", { airportCode }, runtime);
    toolCallsMade.push("get_pickup_instructions");
    timed(tTool, "tool:get_pickup_instructions", timings);
    roundsUsed = 1;
    const digest = buildDigest("get_pickup_instructions", outcome.body);
    const reply = (await phraseReply(history, digest, llmCall)) ?? FALLBACK_REPLY;
    timings.push({ stage: "total", ms: Date.now() - tStart });
    return { reply, toolCallsMade, roundsUsed, state, timings };
  }

  // Everything else: the general LLM tool loop.
  const tLoop = Date.now();
  const loopResult = await runConversationTurn(history, llmCall, runtime);
  timed(tLoop, "llm_loop", timings);
  roundsUsed = loopResult.roundsUsed;
  toolCallsMade.push(...loopResult.toolCallsMade);
  timings.push({ stage: "total", ms: Date.now() - tStart });
  return { reply: loopResult.reply, toolCallsMade, roundsUsed, state, timings };
}
