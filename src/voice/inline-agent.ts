// Inline voice-call agent (Step 4B fallback).
//
// The actor-based CrewPickupAgent persists per-call state as actor snapshots.
// When the actor service cannot persist (platform storage quota), every actor
// method invocation fails with a 500 — so this module provides the same
// VoiceAgentStub surface backed by a KV namespace binding instead.
//
// The inline agent stores one JSON record per live call under
// `voice/call/<callControlId>` with a 24h TTL, so state survives isolate
// restarts and is isolated per call. Conversation history, call phase, and
// the LLM/tool loop are identical to the actor implementation.

import type { IdFromNameOptions } from "@telnyx/edge-runtime";
import { makeLlmCall, type CallPhase, type CallState, type VoiceAgentEnv } from "./agent.ts";
import type { ChatMessage } from "./conversation.ts";
import {
  planAgentTurn,
  type AgentTurnResult,
  type AgentTurnStart,
  type TurnState,
} from "./turn.ts";
import { createToolRuntime, type ToolEnv } from "../tools/runtime.ts";
import { resolveToolEnv } from "../tools/secrets.ts";
import type { ToolRuntime } from "../tools/types.ts";
import type { VoiceAgentStub } from "./webhook.ts";

/** KV namespace surface used by the inline agent. */
export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list?(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys?: Array<{ name: string }>;
    cursor?: string;
    data?: Array<{ key: string }>;
  }>;
}

export interface VoiceKvEnv extends VoiceAgentEnv {
  VOICE_KV?: unknown;
}

const CALL_TTL_SECONDS = 24 * 3600;
const MAX_HISTORY = 20;
const MAX_EVENTS = 50;
/** Max calls cached in this isolate (LRU by insertion order). */
const MAX_CACHED_CALLS = 64;

interface SharedCall {
  record: InlineCallRecord;
  pending: boolean;
  writer: Promise<void> | null;
}

interface InlineCallRecord extends CallState {
  history: ChatMessage[];
  /** Speak stages already retried after a speak.failure (no-loop guard). */
  speakRetried?: string[];
  /** True once transcription has been started for this call. */
  transcriptionActive?: boolean;
  events: Array<{
    eventType: string;
    at: number;
    payloadSummary: string;
    action?: string;
    error?: string;
  }>;
}

function kvOf(env: VoiceKvEnv): KvNamespaceLike {
  const kv = env.VOICE_KV as KvNamespaceLike | undefined;
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") {
    throw new Error("VOICE_KV storage binding unavailable");
  }
  return kv;
}

export function inlineCallKey(callControlId: string): string {
  return `voice/call/${callControlId.replace(/[^0-9a-zA-Z._-]/g, "")}`;
}

// Per-isolate shared call records. Webhook events for the same call arrive as
// separate HTTP requests, often in the same isolate: sharing one in-memory
// record avoids a KV read per event, and coalesced write-behind avoids a KV
// write per mutation. Measured on a live call: 5+ awaited KV puts in a row
// cost ~4.9s of dead air before the turn engine even started.
const shared = new Map<string, SharedCall>();

function sharedCall(key: string): SharedCall {
  let entry = shared.get(key);
  if (!entry) {
    entry = { record: null as unknown as InlineCallRecord, pending: false, writer: null };
    shared.set(key, entry);
    // Simple LRU cap: evict the oldest entry (insertion order).
    while (shared.size > MAX_CACHED_CALLS) {
      const oldest = shared.keys().next().value;
      if (oldest === undefined) break;
      shared.delete(oldest);
    }
  }
  return entry;
}

function persistSoon(kv: KvNamespaceLike, key: string, entry: SharedCall): void {
  // Fire-and-forget: state ops must never block the webhook path on a KV
  // write. The record object is mutated in place, so later puts always carry
  // the cumulative state (write order preserves monotonicity).
  void kv
    .put(key, JSON.stringify(entry.record), { expirationTtl: CALL_TTL_SECONDS })
    .catch(() => {
      // Durable persistence is best-effort; the in-memory record stays hot.
    });
}

export function createInlineAgent(env: VoiceKvEnv, callControlId: string): VoiceAgentStub {
  const kv = kvOf(env);
  const key = inlineCallKey(callControlId);
  const entry = sharedCall(key);

  async function load(): Promise<InlineCallRecord> {
    if (entry.record) return entry.record;
    const raw = await kv.get(key);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as InlineCallRecord;
        if (parsed && typeof parsed === "object") {
          entry.record = parsed;
          return parsed;
        }
      } catch {
        // Corrupt record — start fresh.
      }
    }
    const fresh: InlineCallRecord = {
      callControlId,
      from: "",
      to: "",
      phase: "init",
      turnCount: 0,
      startedAt: Date.now(),
      recentReplies: [],
      history: [],
      events: [],
    };
    entry.record = fresh;
    return fresh;
  }

  function save(record: InlineCallRecord): void {
    record.events = record.events.slice(-MAX_EVENTS);
    record.history = record.history.slice(-MAX_HISTORY);
    entry.record = record;
    persistSoon(kv, key, entry);
  }

  const agent: VoiceAgentStub = {
    async recordStart(_callControlId, from, to) {
      const fresh = await load();
      save({
        ...fresh,
        callControlId,
        from,
        to,
        phase: "answering",
        startedAt: Date.now(),
        recentReplies: [],
      });
    },

    async setPhase(phase) {
      const record = await load();
      const patch: Partial<InlineCallRecord> = { phase: phase as CallPhase };
      if (phase === "listening") patch.listeningSince = Date.now();
      save({ ...record, ...patch });
    },

    async appendUser(text) {
      const record = await load();
      record.history.push({ role: "user", content: text });
      save({
        ...record,
        lastTranscript: text,
        lastTranscriptAt: Date.now(),
        lastProcessedTurn: { text, at: Date.now() },
        turnCount: record.turnCount + 1,
      });
    },

    async respond() {
      const start = await this.respondStart();
      return start.kind === "ready" ? (start.reply ?? "") : await start.final;
    },

    async finishCall() {
      const record = await load();
      save({ ...record, phase: "done", endedAt: Date.now() });
      // Hangup is not a hot path — make the terminal state durable.
      await kv.put(key, JSON.stringify({ ...record, phase: "done", endedAt: Date.now() }), {
        expirationTtl: CALL_TTL_SECONDS,
      });
    },

    async recordEvent(event) {
      const record = await load();
      record.events.push(event);
      save(record);
    },

    async markSpeakRetried(stage) {
      const record = await load();
      const retried = record.speakRetried ?? [];
      if (retried.includes(stage)) return false;
      record.speakRetried = [...retried, stage];
      save(record);
      return true;
    },

    async markTranscriptionStarted() {
      const record = await load();
      if (record.transcriptionActive) return false;
      record.transcriptionActive = true;
      save(record);
      return true;
    },

    async bumpTurn() {
      const record = await load();
      const turnSeq = (record.turnSeq ?? 0) + 1;
      save({ ...record, turnSeq, callerHolding: false });
      return turnSeq;
    },

    async noteAck(text) {
      const record = await load();
      save({
        ...record,
        lastAck: text,
        recentReplies: [...(record.recentReplies ?? []), text].slice(-5),
      });
    },

    async setCallerHolding(holding) {
      const record = await load();
      save({ ...record, callerHolding: holding });
    },

    async respondStart() {
      const record = await load();
      const llmCall = makeLlmCall(env);
      // Tests can inject a stub runtime; production resolves the real one.
      const injected = (env as { VOICE_TOOL_RUNTIME?: ToolRuntime }).VOICE_TOOL_RUNTIME;
      const runtime = injected ?? createToolRuntime(await resolveToolEnv({} as ToolEnv));
      const turnState: TurnState = {
        collectedFlight: record.collectedFlight,
        askedAirline: record.askedAirline,
        askedRepeat: record.askedRepeat,
        searchedFlight: record.searchedFlight,
        pendingQuestion: record.pendingQuestion,
        resolvedTrip: record.resolvedTrip,
        lastAck: record.lastAck,
        callerHolding: record.callerHolding,
        turnSeq: record.turnSeq,
      };
      const persist = (result: AgentTurnResult): string => {
        const now = Date.now();
        const fresh = record;
        fresh.collectedFlight = result.state.collectedFlight;
        fresh.askedAirline = result.state.askedAirline;
        fresh.askedRepeat = result.state.askedRepeat;
        fresh.searchedFlight = result.state.searchedFlight;
        fresh.pendingQuestion = result.state.pendingQuestion;
        fresh.resolvedTrip = result.state.resolvedTrip;
        fresh.lastAck = result.state.lastAck;
        fresh.callerHolding = result.state.callerHolding;
        fresh.lastToolCalls = result.toolCallsMade;
        fresh.lastRoundsUsed = result.roundsUsed;
        fresh.timings = [...(fresh.timings ?? []), ...result.timings.map((t) => ({ ...t, at: now }))].slice(-24);
        for (const t of result.timings) {
          console.log(`[voice-timing] call=${callControlId.slice(-8)} stage=${t.stage} ms=${t.ms}`);
        }
        fresh.history.push({ role: "assistant", content: result.reply });
        fresh.recentReplies = [...(fresh.recentReplies ?? []), result.reply].slice(-5);
        fresh.lastReply = result.reply;
        save(fresh);
        return result.reply;
      };
      const plan = planAgentTurn(record.lastTranscript ?? "", turnState, record.history, llmCall, runtime);
      if (plan.kind === "ready") {
        const result = await plan.run();
        const reply = await persist(result);
        return { kind: "ready", reply, final: Promise.resolve(reply) };
      }
      const final = plan
        .run()
        .then((result) => persist(result))
        .catch((e: unknown) => {
          const message = e instanceof Error ? e.message : String(e);
          if (!message.includes("timeout")) {
            console.error("[voice-inline] conversation turn failed:", message);
          }
          return "Sorry, I had trouble looking that up. Could you say it again?";
        });
      return { kind: plan.kind, ack: plan.ack, final };
    },

    async isOwnSpeech(transcript) {      const norm = transcript.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
      if (!norm || norm.length < 3) return false;
      const transWords = new Set(norm.split(/\s+/));
      const record = await load();
      for (const reply of record.recentReplies ?? []) {
        const replyNorm = reply.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
        const replyWords = new Set(replyNorm.split(/\s+/));
        if (replyWords.size === 0) continue;
        let overlap = 0;
        for (const w of transWords) {
          if (replyWords.has(w) && w.length > 3) overlap++;
        }
        const overlapRatio = overlap / Math.min(transWords.size, replyWords.size);
        if (overlapRatio >= 0.5) return true;
      }
      return false;
    },

    async getDebugState() {
      const record = await load();
      return {
        state: record as unknown as CallState,
        messageCount: record.history.length,
        lastMessage: record.history.length
          ? record.history[record.history.length - 1]
          : null,
      };
    },
  };

  return agent;
}

/** Namespace-like that always resolves to a fresh inline agent. */
export interface VoiceAgentNamespaceLike {
  idFromName(name: string, options?: IdFromNameOptions): VoiceAgentStub;
}

export function createInlineNamespace(env: VoiceKvEnv): VoiceAgentNamespaceLike {
  return {
    idFromName(name: string, _options?: IdFromNameOptions): VoiceAgentStub {
      return createInlineAgent(env, name);
    },
  };
}
