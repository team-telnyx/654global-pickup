// CrewPickupAgent — one durable actor per live phone call (Step 4B).
//
// Mirrors the official edge-voice-agent pattern: the Call Control webhook
// handler (src/voice/webhook.ts) drives the actor through
// answering → greeting → listening → thinking → replying → done.
// Conversation history is durable (this.messages); call state is durable
// (getState/setState). LLM inference uses the zero-credential [telnyx]
// binding; the three business tools run against the Step 4A ToolRuntime so
// every spoken fact comes from real Moovex/iCabbi data.

import { Agent } from "@telnyx/edge-runtime";
import {
  DEFAULT_MODEL,
  LLM_TIMEOUT_MS,
  PROCESSING_ERROR_REPLY,
  SYSTEM_PROMPT,
} from "./prompts.ts";
import {
  extractReply,
  extractToolCalls,
  type ChatMessage,
  type LlmCall,
} from "./conversation.ts";
import {
  planAgentTurn,
  runAgentTurn,
  type AgentTurnStart,
  type ResolvedTrip,
  type TurnState,
} from "./turn.ts";
import { createToolRuntime, type ToolEnv } from "../tools/runtime.ts";
import { resolveToolEnv } from "../tools/secrets.ts";
import type { ToolRuntime } from "../tools/types.ts";

export type CallPhase =
  | "init"
  | "answering"
  | "greeting"
  | "listening"
  | "thinking"
  | "replying"
  | "done";

export interface CallState extends Record<string, unknown> {
  callControlId: string;
  from: string;
  to: string;
  phase: CallPhase;
  turnCount: number;
  startedAt: number;
  endedAt?: number;
  lastTranscript?: string;
  /** When the last transcript arrived — used to merge STT-split utterances. */
  lastTranscriptAt?: number;
  /** The turn most recently accepted for processing (duplicate-suppression). */
  lastProcessedTurn?: { text: string; at: number };
  lastReply?: string;
  listeningSince?: number;
  recentReplies: string[];
  lastToolCalls?: string[];
  lastRoundsUsed?: number;
  /** Turn-engine conversation state (see src/voice/turn.ts). */
  collectedFlight?: TurnState["collectedFlight"];
  askedAirline?: boolean;
  askedRepeat?: boolean;
  searchedFlight?: string;
  pendingQuestion?: TurnState["pendingQuestion"];
  resolvedTrip?: ResolvedTrip;
  /** Speak stages already retried after a speak failure (no-loop guard). */
  speakRetried?: string[];
  /** True once transcription has been started for this call (start-once guard). */
  transcriptionActive?: boolean;
  /** Monotonic turn counter — used to drop stale replies after barge-in. */
  turnSeq?: number;
  /** Caller asked for time — the silence window extends once before reprompting. */
  callerHolding?: boolean;
  /** Last acknowledgment spoken (for speak-failure retry). */
  lastAck?: string;
  /** Measured per-stage latencies for the last few turns. */
  timings?: Array<{ stage: string; ms: number; at: number }>;
}

/** Minimal structural view of the [telnyx] binding the agent uses. */
export interface VoiceAgentEnv {
  TELNYX?: {
    ai?: {
      openai?: {
        chat?: {
          createCompletion(body: Record<string, unknown>): Promise<unknown>;
        };
      };
    };
  };
  AI_MODEL?: string;
  [key: string]: unknown;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
  });
  // Swallow the rejection when the real promise wins the race.
  timeoutPromise.catch(() => undefined);
  return Promise.race([
    promise,
    timeoutPromise,
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Build the LLM adapter over the zero-credential Telnyx AI binding. */
export function makeLlmCall(env: VoiceAgentEnv): LlmCall {
  return async (messages, tools) => {
    const client = env.TELNYX?.ai?.openai?.chat;
    if (!client || typeof client.createCompletion !== "function") {
      throw new Error("TELNYX AI binding unavailable");
    }
    const params: Record<string, unknown> = {
      model: env.AI_MODEL || DEFAULT_MODEL,
      messages,
      max_tokens: 512,
      temperature: 0.6,
    };
    if (tools.length > 0) {
      params.tools = tools;
      params.tool_choice = "auto";
    }
    const response = await withTimeout(
      Promise.resolve(client.createCompletion(params)),
      LLM_TIMEOUT_MS,
      "LLM",
    );
    const content = extractReply(response);
    const toolCalls = extractToolCalls(response);
    if (!content && toolCalls.length === 0) {
      console.error(
        "[voice-llm] empty completion — model:",
        params.model,
        "roles:",
        messages.map((m) => m.role).join(","),
        "tools:",
        tools.length,
        "raw:",
        JSON.stringify(response).slice(0, 800),
      );
    }
    return {
      content,
      toolCalls,
    };
  };
}

/**
 * CrewPickupAgent — holds the call state and drives the conversation.
 * Public async methods are remotely callable via `idFromName(...).method()`.
 */
export class CrewPickupAgent extends Agent<VoiceAgentEnv, CallState> {
  protected override initialState(): CallState {
    return {
      callControlId: "",
      from: "",
      to: "",
      phase: "init",
      turnCount: 0,
      startedAt: Date.now(),
      recentReplies: [],
    };
  }

  async recordStart(callControlId: string, from: string, to: string): Promise<void> {
    await this.setState({
      ...(await this.getState()),
      callControlId,
      from,
      to,
      phase: "answering",
      startedAt: Date.now(),
      recentReplies: [],
    });
  }

  async setPhase(phase: CallPhase): Promise<void> {
    const state = await this.getState();
    const patch: Partial<CallState> = { phase };
    if (phase === "listening") {
      patch.listeningSince = Date.now();
    }
    await this.setState({ ...state, ...patch });
  }

  async appendUser(text: string): Promise<void> {
    await this.messages.add("user", text);
    const state = await this.getState();
    await this.setState({
      ...state,
      lastTranscript: text,
      lastTranscriptAt: Date.now(),
      lastProcessedTurn: { text, at: Date.now() },
      turnCount: state.turnCount + 1,
    });
  }

  async appendAssistant(text: string): Promise<void> {
    await this.messages.add("assistant", text);
    const state = await this.getState();
    const recentReplies = [...(state.recentReplies ?? []), text].slice(-5);
    await this.setState({ ...state, lastReply: text, recentReplies });
  }

  /**
   * Detect the agent hearing its own TTS output (echo) before treating a
   * transcript as caller speech. Token-overlap against recent replies.
   */
  async isOwnSpeech(transcript: string): Promise<boolean> {
    const norm = transcript.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
    if (!norm || norm.length < 3) return false;
    const transWords = new Set(norm.split(/\s+/));
    const state = await this.getState();
    for (const reply of state.recentReplies ?? []) {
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
  }

  /**
   * One-shot guard for speak-failure retries (see webhook.ts). Stored in
   * durable call state so it survives isolate restarts.
   */
  async markSpeakRetried(stage: string): Promise<boolean> {
    const state = await this.getState();
    const retried: string[] = state.speakRetried ?? [];
    if (retried.includes(stage)) return false;
    await this.setState({
      ...state,
      speakRetried: [...retried, stage],
    });
    return true;
  }

  /**
   * One-shot guard so transcription starts exactly once per call (see
   * webhook.ts call.speak.ended). Stored in durable call state so it survives
   * isolate restarts. Returns true the first time (should start), false after.
   */
  async markTranscriptionStarted(): Promise<boolean> {
    const state = await this.getState();
    if (state.transcriptionActive) return false;
    await this.setState({
      ...state,
      transcriptionActive: true,
    });
    return true;
  }

  /**
   * Bump the turn sequence and clear any hold flag — the caller spoke again.
   * Returns the new token; the webhook uses it to drop stale replies.
   */
  async bumpTurn(): Promise<number> {
    const state = await this.getState();
    const turnSeq = (state.turnSeq ?? 0) + 1;
    await this.setState({ ...state, turnSeq, callerHolding: false });
    return turnSeq;
  }

  /** Record the acknowledgment text (echo filtering + speak-failure retry). */
  async noteAck(text: string): Promise<void> {
    const state = await this.getState();
    await this.setState({
      ...state,
      lastAck: text,
      recentReplies: [...(state.recentReplies ?? []), text].slice(-5),
    });
  }

  /** Set/clear the "caller is holding" flag (extends the silence window once). */
  async setCallerHolding(holding: boolean): Promise<void> {
    const state = await this.getState();
    await this.setState({ ...state, callerHolding: holding });
  }

  /**
   * Two-phase turn: classify the utterance deterministically and either return
   * a ready-to-speak reply immediately (no tool, no LLM) or an acknowledgment
   * to speak now while the tools + LLM resolve in `final`. This is what gets
   * first audio out well under a second of pipeline time.
   */
  async respondStart(): Promise<AgentTurnStart> {
    const history = (await this.messages.toOpenAI()) as unknown as ChatMessage[];
    const env = (this.env ?? {}) as VoiceAgentEnv;
    const llmCall = makeLlmCall(env);
    const state = await this.getState();
    const turnState: TurnState = {
      collectedFlight: state.collectedFlight,
      askedAirline: state.askedAirline,
      askedRepeat: state.askedRepeat,
      searchedFlight: state.searchedFlight,
      pendingQuestion: state.pendingQuestion,
      resolvedTrip: state.resolvedTrip,
      lastAck: state.lastAck,
      callerHolding: state.callerHolding,
      turnSeq: state.turnSeq,
    };
    // Tests can inject a stub runtime; production resolves the real one.
    const injected = (this.env as { VOICE_TOOL_RUNTIME?: ToolRuntime } | undefined)?.VOICE_TOOL_RUNTIME;
    const runtime = injected ?? createToolRuntime(await resolveToolEnv({} as ToolEnv));

    const plan = planAgentTurn(state.lastTranscript ?? "", turnState, history, llmCall, runtime);
    if (plan.kind === "ready") {
      const result = await plan.run();
      await this.persistTurn(result);
      return { kind: "ready", reply: result.reply, final: Promise.resolve(result.reply) };
    }
    // ack / direct: resolve the final reply in the deferred continuation.
    const final = plan
      .run()
      .then(async (result) => {
        await this.persistTurn(result);
        return result.reply;
      })
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        if (!message.includes("timeout")) {
          console.error("[voice] conversation turn failed:", message);
        }
        return PROCESSING_ERROR_REPLY;
      });
    return { kind: plan.kind, ack: plan.ack, final };
  }

  /** Persist one turn result to call state (state fields, timings, history). */
  private async persistTurn(result: Awaited<ReturnType<typeof runAgentTurn>>): Promise<void> {
    const now = Date.now();
    const merged = await this.getState();
    await this.setState({
      ...merged,
      collectedFlight: result.state.collectedFlight,
      askedAirline: result.state.askedAirline,
      askedRepeat: result.state.askedRepeat,
      searchedFlight: result.state.searchedFlight,
      pendingQuestion: result.state.pendingQuestion,
      resolvedTrip: result.state.resolvedTrip,
      lastAck: result.state.lastAck,
      callerHolding: result.state.callerHolding,
      lastToolCalls: result.toolCallsMade,
      lastRoundsUsed: result.roundsUsed,
      timings: [...(merged.timings ?? []), ...result.timings.map((t) => ({ ...t, at: now }))].slice(-24),
    });
    for (const t of result.timings) {
      console.log(`[voice-timing] call=${this.ctx?.id ?? "?"} stage=${t.stage} ms=${t.ms}`);
    }
    await this.appendAssistant(result.reply);
  }

  /**
   * Run one conversation turn: deterministic extraction → direct tool call →
   * single phrasing LLM call (see src/voice/turn.ts). Falls back to the
   * generic tool loop only when no fast path applies.
   */
  async respond(): Promise<string> {
    const start = await this.respondStart();
    return start.kind === "ready" ? (start.reply ?? "") : await start.final;
  }

  async finishCall(): Promise<void> {
    const state = await this.getState();
    await this.setState({ ...state, phase: "done", endedAt: Date.now() });
  }

  async recordEvent(event: {
    eventType: string;
    at: number;
    payloadSummary: string;
    action?: string;
    error?: string;
  }): Promise<void> {
    const state = await this.getState();
    const events = (state as CallState & { events?: unknown[] }).events ?? [];
    events.push(event);
    const trimmed = events.slice(-50);
    await this.setState({ ...state, events: trimmed } as CallState & { events?: unknown[] });
  }

  async getDebugState(): Promise<{
    state: CallState;
    messageCount: number;
    lastMessage: unknown;
  }> {
    const state = await this.getState();
    const messageCount = await this.messages.count();
    const lastMessage = await this.messages.last();
    return { state, messageCount, lastMessage };
  }
}
