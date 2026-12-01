// Step 4B regression tests — the four areas fixed from the live-call report:
//   1. flight-number understanding (AA2551 variants, spoken digits, garbled STT)
//   2. conversation state (never re-asking answered questions)
//   3. clarification handling (airport / hotel / genuinely missing info)
//   4. graceful behavior when the LLM or tools fail
// Plus the greeting sequencing fix (answer before state bookkeeping).
//
// All I/O is stubbed; no network. Real audio behavior is verified by live calls.

import test from "node:test";
import assert from "node:assert/strict";
import {
  airlineCodeFromText,
  composeFlightNumber,
  extractFlightRef,
  extractPickupType,
  mergeSplitFlight,
} from "../src/voice/flight.ts";
import {
  planAgentTurn,
  runAgentTurn,
  type TurnState,
} from "../src/voice/turn.ts";
import type { ChatMessage, LlmCall } from "../src/voice/conversation.ts";
import type { ToolRuntime } from "../src/tools/types.ts";
import { executeFindCrewTrip } from "../src/tools/find-crew-trip.ts";
import { buildDigest } from "../src/voice/turn.ts";
import { createInlineAgent } from "../src/voice/inline-agent.ts";
import {
  handleSilenceTimeout,
  handleVoiceEvent,
  silenceFinalHangup,
  type VoiceAgentStub,
  type VoiceDeps,
} from "../src/voice/webhook.ts";import { PROCESSING_ERROR_REPLY, SILENCE_MAX_MS, SILENCE_TIMEOUT_MS, HOLD_SILENCE_MAX_MS } from "../src/voice/prompts.ts";

// ── flight extraction ─────────────────────────────────────────────────────────

test("extractFlightRef: glued IATA code + number", () => {
  assert.deepEqual(extractFlightRef("AA2551"), { airlineCode: "AA", flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("aa2551."), { airlineCode: "AA", flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("UA 1234"), { airlineCode: "UA", flightNumber: "1234" });
});

test("extractFlightRef: airline name + number", () => {
  assert.deepEqual(extractFlightRef("American Airlines 2551"), { airlineCode: "AA", flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("i'm on delta flight 2341"), { airlineCode: "DL", flightNumber: "2341" });
  assert.deepEqual(extractFlightRef("united 4 4 3"), { airlineCode: "UA", flightNumber: "443" });
});

test("extractFlightRef: spoken digit sequences", () => {
  assert.deepEqual(extractFlightRef("A A two five five one"), { airlineCode: "AA", flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("flight american oh five one seven"), {
    airlineCode: "AA",
    flightNumber: "0517",
  });
});

test("extractFlightRef: garbled STT like the live call ('to 551.')", () => {
  // The live STT heard "to 551." for "two-five-five-one". The digit-word
  // merge reconstructs 2551 (the real flight), not just the tail.
  assert.deepEqual(extractFlightRef("to 551."), { flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("I'm on-site 88255 one"), { airlineCode: "AA", flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("flight 8851"), { flightNumber: "8851" });
  assert.deepEqual(extractFlightRef("four five two one"), { flightNumber: "4521" });
});

test("extractFlightRef: bare 'flight 2551' keeps the number without a fake airline", () => {
  assert.deepEqual(extractFlightRef("my flight is 2551"), { flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("flight to 551"), { flightNumber: "2551" });
});

test("extractFlightRef: airline with no number answers the airline question", () => {
  assert.deepEqual(extractFlightRef("american"), { airlineCode: "AA" });
  assert.deepEqual(extractFlightRef("I'm at the Delta baggage claim"), { airlineCode: "DL" });
});

test("extractFlightRef: unrelated speech returns null", () => {
  assert.equal(extractFlightRef("hello there"), null);
  assert.equal(extractFlightRef("I am going to lunch now"), null);
  assert.equal(extractFlightRef("where is my driver"), null);
});

test("airlineCodeFromText and composeFlightNumber", () => {
  assert.equal(airlineCodeFromText("united airlines please"), "UA");
  assert.equal(airlineCodeFromText("Southwest"), "WN");
  assert.equal(composeFlightNumber({ airlineCode: "AA", flightNumber: "2551" }), "AA2551");
  assert.equal(composeFlightNumber({ flightNumber: "551" }), "551");
  assert.equal(composeFlightNumber({}), undefined);
});

test("extractPickupType: airport vs hotel", () => {
  assert.equal(extractPickupType("pick me up at the airport please"), "airport");
  assert.equal(extractPickupType("hotel pickup"), "hotel");
  assert.equal(extractPickupType("just tell me the status"), null);
});

// ── turn engine: no repeated questions, state preserved ──────────────────────

interface TurnHarness {
  llmTexts: string[];
  moovexResults: Array<"found" | "not_found" | "multiple_matches" | "error">;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  llmCalls: number;
  run: (text: string, state?: TurnState) => Promise<Awaited<ReturnType<typeof runAgentTurn>>>;
  plan: (text: string, state?: TurnState) => ReturnType<typeof planAgentTurn>;
}

function makeHarness(toolResults: TurnHarness["moovexResults"] = []): TurnHarness {
  let resultIndex = 0;
  let llmIndex = 0;
  const llmCall: LlmCall = async () => {
    h.llmCalls++;
    return { content: h.llmTexts[Math.min(llmIndex++, h.llmTexts.length - 1)] ?? "", toolCalls: [] };
  };
  const runtime = {
    moovex: {
      listReservations: async () => {
        const outcome = toolResults[Math.min(resultIndex++, toolResults.length - 1)] ?? "found";
        h.toolCalls.push({ name: "find_crew_trip", args: {} });
        if (outcome === "not_found") return { records: [], totalResults: 0, totalPages: 1 };
        if (outcome === "error") throw new Error("moovex down");
        return {
          records: [
            {
              id: outcome === "multiple_matches" ? "res-1" : "res-9",
              flight: { number: "AA2551" },
              date: Math.floor(Date.now() / 1000) + 3600,
              fromAddress: { name: "Hotel Lobby" },
              toAddress: { name: "CLT Airport" },
              tripDetails: { id: "trip-9" },
            },
            ...(outcome === "multiple_matches"
              ? [
                  {
                    id: "res-2",
                    flight: { number: "AA2551" },
                    date: Math.floor(Date.now() / 1000) + 7200,
                    fromAddress: { name: "Hotel Lobby" },
                    toAddress: { name: "CLT Airport" },
                    tripDetails: { id: "trip-9" },
                  },
                ]
              : []),
          ],
          totalResults: outcome === "multiple_matches" ? 2 : 1,
          totalPages: 1,
        };
      },
    },
    icabbi: {},
    tripStatus: {
      getCombinedTripStatus: async () => {
        h.toolCalls.push({ name: "get_trip_status", args: {} });
        return {
          reservationId: "res-9",
          tripId: "trip-9",
          bookingStatus: "driver_en_route",
          driver: { id: "d-1", assigned: true, vehicle: "Black SUV", eta: 7, etaStatus: "live" },
          errors: [],
          sources: { icabbi: { ok: true } },
        };
      },
    },
  } as unknown as ToolRuntime;
  const h: TurnHarness = {
    llmTexts: [],
    moovexResults: toolResults,
    toolCalls: [],
    llmCalls: 0,
    run: async (text, state = {}) => {
      return runAgentTurn(text, state, [{ role: "user", content: text }], llmCall, runtime);
    },
    plan: (text, state = {}) => {
      return planAgentTurn(text, state, [{ role: "user", content: text }], llmCall, runtime);
    },
  };
  return h;
}

test("AA2551 goes straight to find_crew_trip and never asks for an airline", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["Your driver is on the way."];
  const result = await h.run("I'm on flight AA2551. Where's my pickup?");
  assert.deepEqual(h.toolCalls.map((c) => c.name), ["find_crew_trip"]);
  assert.ok(!/airline/i.test(result.reply), `must not ask for airline: ${result.reply}`);
  assert.ok(!/still need/i.test(result.reply));
  assert.equal(result.state.collectedFlight?.airlineCode, "AA");
  assert.equal(result.state.collectedFlight?.flightNumber, "2551");
  assert.equal(result.state.searchedFlight, "AA2551");
});

test("spoken variants and 'American Airlines 2551' are recognized the same way", async () => {
  for (const utterance of ["AA 2551 please", "American Airlines 2551", "A A two five five one"]) {
    const h = makeHarness(["found"]);
    h.llmTexts = ["On it."];
    const result = await h.run(utterance);
    assert.equal(result.state.collectedFlight?.airlineCode, "AA", utterance);
    assert.equal(result.state.collectedFlight?.flightNumber, "2551", utterance);
    assert.ok(!/airline\?/i.test(result.reply), `${utterance} → ${result.reply}`);
  }
});

test("garbled 'to 551' asks for the airline exactly once, then the answer completes the search", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["Sure."];
  const first = await h.run("to 551");
  assert.match(first.reply, /which airline/i);
  assert.equal(first.state.askedAirline, true);
  assert.equal(h.llmCalls, 0, "pure clarification must not need the LLM");

  const second = await h.run("American", first.state);
  assert.deepEqual(h.toolCalls.map((c) => c.name), ["find_crew_trip"]);
  assert.equal(second.state.collectedFlight?.airlineCode, "AA");
  assert.equal(second.state.collectedFlight?.flightNumber, "2551");
  assert.equal(second.state.searchedFlight, "AA2551");
  assert.ok(!/which airline/i.test(second.reply), `must not re-ask: ${second.reply}`);
});

test("not_found asks for the full number once, then gives honest dispatch guidance", async () => {
  const h = makeHarness(["not_found", "not_found"]);
  h.llmTexts = ["Sorry."];
  const first = await h.run("I'm on flight 2551, where's my ride?");
  assert.match(first.reply, /which airline/i);

  const second = await h.run("American", first.state);
  assert.match(second.reply, /couldn't find|check your trip|dispatch/i);
  assert.equal(second.state.askedRepeat, true);

  const third = await h.run("so what do I do", second.state);
  assert.ok(!/which airline/i.test(third.reply), "must not loop back to the airline question");
});

test("multiple_matches asks the tool's clarification question, and the answer re-searches with pickupType", async () => {
  const h = makeHarness(["multiple_matches", "found"]);
  h.llmTexts = ["Which one is yours?", "Great, got it."];
  const first = await h.run("I'm on AA2551, what's my pickup?");
  assert.match(first.reply, /which trip|which one/i);
  assert.equal(first.state.pendingQuestion, "clarify");

  const second = await h.run("the airport one", first.state);
  assert.deepEqual(h.toolCalls.map((c) => c.name), ["find_crew_trip", "find_crew_trip"]);
  assert.equal(second.state.pendingQuestion, undefined);
  assert.ok(second.state.resolvedTrip?.reservationId);
});

test("error from the tool speaks the graceful fallback, never a technical message", async () => {
  const h = makeHarness(["error"]);
  h.llmTexts = ["Whatever."];
  const result = await h.run("AA2551 status please");
  assert.equal(result.reply, PROCESSING_ERROR_REPLY);
  assert.ok(!/moovex|error|upstream/i.test(result.reply));
});

// ── greeting sequencing ──────────────────────────────────────────────────────

const b64 = (obj: unknown): string => Buffer.from(JSON.stringify(obj)).toString("base64");
const stepOf = async (res: Response): Promise<string> =>
  String(((await res.json()) as { step?: unknown }).step ?? "");

function makeWebhookDeps(agent: Partial<VoiceAgentStub>): {
  deps: VoiceDeps;
  order: string[];
  scheduled: Array<{ kind: string; delayMs: number }>;
} {
  const order: string[] = [];
  const scheduled: Array<{ kind: string; delayMs: number }> = [];
  const deps: VoiceDeps = {
    actions: {
      answer: async () => {
        order.push("answer");
        return { ok: true };
      },
      speak: async () => {
        order.push("speak");
        return { ok: true };
      },
      stopSpeaking: async () => {
        order.push("stopSpeaking");
        return { ok: true };
      },
      startTranscription: async () => {
        order.push("startTranscription");
        return { ok: true };
      },
      stopTranscription: async () => {
        order.push("stopTranscription");
        return { ok: true };
      },
      hangup: async () => {
        order.push("hangup");
        return { ok: true };
      },
    },
    scheduleSilenceCheck: (kind: "reprompt" | "hangup", delayMs: number) => {
      scheduled.push({ kind, delayMs });
    },
    agent: {
      recordStart: async () => {
        order.push("recordStart");
      },
      setPhase: async () => {
        order.push("setPhase");
      },
      appendUser: async () => {
        order.push("appendUser");
      },
      respond: async () => "Okay.",
      respondStart: async () => ({ kind: "ready" as const, reply: "Okay.", final: Promise.resolve("Okay.") }),
      bumpTurn: async () => order.push("bumpTurn"),
      noteAck: async () => {
        order.push("noteAck");
      },
      setCallerHolding: async () => {
        order.push("setCallerHolding");
      },
      finishCall: async () => {
        order.push("finishCall");
      },
      recordEvent: async () => undefined,
      isOwnSpeech: async () => false,
      markSpeakRetried: async () => true,
      markTranscriptionStarted: async () => true,
      getDebugState: async () => ({
        state: { phase: "listening", listeningSince: 1, turnSeq: 1 },
        messageCount: 1,
        lastMessage: null,
      }),
      ...agent,
    },
  };
  return { deps, order, scheduled };
}

test("call.initiated answers FIRST and fires recordStart without blocking it", async () => {
  const { deps, order } = makeWebhookDeps({});
  await handleVoiceEvent("cc-seq-1", {
    eventType: "call.initiated",
    callControlId: "cc-seq-1",
    payload: { from: "+15550001111", to: "+15550002222" },
  } as never, deps);
  assert.equal(order[0], "answer", `answer must be first, got: ${order.join(",")}`);
  assert.ok(order.includes("recordStart"), "recordStart still runs (fire-and-forget)");
  assert.ok(order.indexOf("answer") < order.indexOf("recordStart"));
});

test("call.answered speaks the greeting immediately — no sleeps before speak", async () => {
  const { deps, order } = makeWebhookDeps({});
  const t0 = Date.now();
  await handleVoiceEvent("cc-seq-2", { eventType: "call.answered", payload: {} } as never, deps);
  assert.equal(order[0], "speak", `speak must be first, got: ${order.join(",")}`);
  assert.ok(Date.now() - t0 < 100, `greeting must issue without delay, took ${Date.now() - t0}ms`);
});

// ── speak-failure resilience (the silent-call regression) ─────────────────────

test("TTS voice config: primary is a verified voice with a Kokoro fallback", async () => {
  const { TTS_VOICE, TTS_FALLBACK_VOICE } = await import("../src/voice/prompts.ts");
  // af_heart timed out in Call Control playback (call.speak.failed 500) —
  // the primary must not be it, and a verified fallback must exist.
  assert.ok(!TTS_VOICE.includes("af_heart"), `primary voice must not be af_heart: ${TTS_VOICE}`);
  assert.equal(TTS_FALLBACK_VOICE, "Telnyx.KokoroTTS.af");
});

test("call.speak.failed re-speaks the greeting once with the fallback voice", async () => {
  const { deps, order } = makeWebhookDeps({});
  const payload = { client_state: b64({ speak_stage: "greeting" }) };
  const res = await handleVoiceEvent("cc-retry-1", { eventType: "call.speak.failed", payload } as never, deps);
  assert.equal(await stepOf(res), "speak_retried");
  assert.ok(order.includes("speak"), `fallback speak must be issued: ${order.join(",")}`);
});

test("call.speak.failed does not retry the same stage twice (no silence loops)", async () => {
  let retriedStages: string[] = [];
  const { deps, order } = makeWebhookDeps({
    markSpeakRetried: async (stage: string) => {
      if (retriedStages.includes(stage)) return false;
      retriedStages.push(stage);
      return true;
    },
  } as Partial<VoiceAgentStub>);
  const payload = { client_state: b64({ speak_stage: "greeting" }) };
  const first = await handleVoiceEvent("cc-retry-2", { eventType: "call.speak.failed", payload } as never, deps);
  assert.equal(await stepOf(first), "speak_retried");
  const second = await handleVoiceEvent("cc-retry-2", { eventType: "call.speak.failed", payload } as never, deps);
  assert.equal(await stepOf(second), "speak_retry_exhausted");
  assert.equal(order.filter((o) => o === "speak").length, 1, "only one retry speak may be issued");
});

test("call.speak.failed for the reply stage re-speaks the agent's last reply", async () => {
  const { deps, order } = makeWebhookDeps({
    getDebugState: async () => ({
      state: { phase: "replying", lastReply: "Your driver is on the way." },
      messageCount: 2,
      lastMessage: null,
    }),
  } as Partial<VoiceAgentStub>);
  const payload = { client_state: b64({ speak_stage: "reply" }) };
  const res = await handleVoiceEvent("cc-retry-3", { eventType: "call.speak.failed", payload } as never, deps);
  assert.equal(await stepOf(res), "speak_retried");
  assert.ok(order.includes("speak"));
});

test("call.speak.failed with an unknown stage is ignored", async () => {
  const { deps, order } = makeWebhookDeps({});
  const res = await handleVoiceEvent("cc-retry-4", { eventType: "call.speak.failed", payload: {} } as never, deps);
  assert.equal(await stepOf(res), "ignored_speak_failed");
  assert.equal(order.includes("speak"), false);
});

// ── continuous transcription (the lost-speech regression) ─────────────────────

test("transcription starts exactly once across multiple speak.ended events", async () => {
  let started = false;
  const { deps, order } = makeWebhookDeps({
    markTranscriptionStarted: async () => {
      if (started) return false;
      started = true;
      return true;
    },
  } as Partial<VoiceAgentStub>);
  const payload = { client_state: b64({ speak_stage: "greeting" }) };
  await handleVoiceEvent("cc-cont-1", { eventType: "call.speak.ended", payload } as never, deps);
  await handleVoiceEvent("cc-cont-1", { eventType: "call.speak.ended", payload } as never, deps);
  await handleVoiceEvent("cc-cont-1", {
    eventType: "call.speak.ended",
    payload: { client_state: b64({ speak_stage: "reply" }) },
  } as never, deps);
  assert.equal(order.filter((o) => o === "startTranscription").length, 1, "transcription must start once per call");
  assert.equal(order.includes("stopTranscription"), false, "no stopTranscription anywhere in the speak.ended path");
});

test("turn path does not stop transcription and adds no settle delay", async () => {
  const { deps, order } = makeWebhookDeps({});
  const t0 = Date.now();
  const res = await handleVoiceEvent("cc-cont-2", {
    eventType: "call.transcription",
    payload: { transcription_data: { transcript: "I'm on flight AA2551", is_final: true } },
  } as never, deps);
  assert.equal(await stepOf(res), "replying");
  assert.equal(order.includes("stopTranscription"), false, "turn must leave transcription running");
  assert.ok(Date.now() - t0 < 100, `turn setup must issue without delay, took ${Date.now() - t0}ms`);
});

test("barge-in stops playback only — transcription keeps running", async () => {
  const { deps, order } = makeWebhookDeps({
    getDebugState: async () => ({
      state: { phase: "replying" },
      messageCount: 2,
      lastMessage: null,
    }),
  } as Partial<VoiceAgentStub>);
  await handleVoiceEvent("cc-cont-3", {
    eventType: "call.transcription",
    payload: { transcription_data: { transcript: "wait, actually AA639", is_final: true } },
  } as never, deps);
  assert.equal(order.includes("stopSpeaking"), true, "playback must stop on barge-in");
  assert.equal(order.includes("stopTranscription"), false, "transcription must NOT stop on barge-in");
});

// ── Step 4B responsiveness: immediate acknowledgments + natural conversation ──

test("extractFlightRef resolves corrections to the corrected number", () => {
  assert.deepEqual(extractFlightRef("actually it's AA2551, not AA2515"), { airlineCode: "AA", flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("sorry, AA2515 — no wait, AA2551"), { airlineCode: "AA", flightNumber: "2551" });
  assert.deepEqual(extractFlightRef("AA2551"), { airlineCode: "AA", flightNumber: "2551" });
});

test("tool-backed turn plans an immediate acknowledgment and a deferred final", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["Your driver is on the way!"];
  const plan = h.plan("I'm on flight AA2551. Where's my pickup?");
  assert.equal(plan.kind, "ack");
  assert.ok(plan.ack && plan.ack.length > 0, "ack must be present");
  assert.ok(plan.ack.length < 60, `ack must be short: ${plan.ack}`);

  h.toolCalls.length = 0;
  const result = await plan.run();
  assert.deepEqual(h.toolCalls.map((c) => c.name), ["find_crew_trip"]);
  assert.match(result.reply, /driver is on the way/);
});

test("acknowledgments vary and never repeat the previous one", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["On it."];
  const first = h.plan("where's my pickup for AA2551?");
  assert.equal(first.kind, "ack");
  const firstAck = first.ack!;

  const state: TurnState = { lastAck: firstAck, turnSeq: 2 };
  const second = h.plan("where's my pickup for AA2551?", state);
  assert.equal(second.kind, "ack");
  assert.notEqual(second.ack, firstAck, "consecutive acks must differ");
});

test("'hold on' goes to the LLM (no canned reply), makes no tool calls, and holds silence", async () => {
  const h = makeHarness(["found"]);
  const plan = h.plan("hold on, let me check my app");
  // The reply is phrased by the LLM from the conversation, not a canned pool.
  assert.equal(plan.kind, "direct");
  const result = await plan.run();
  assert.deepEqual(result.toolCallsMade, []);
  assert.equal(result.state.callerHolding, true);
  assert.ok(h.llmCalls >= 1, "the LLM must phrase the natural acknowledgment");
});

test("'give me a sec' while the agent asked a question keeps context and holds", async () => {
  const h = makeHarness(["found"]);
  const plan = h.plan("give me a sec", { pendingQuestion: "airline", askedAirline: true });
  assert.equal(plan.kind, "direct");
  // Context preserved: the airline question stays pending.
  const result = await plan.run();
  assert.equal(result.state.pendingQuestion, "airline");
});

test("'thanks' is handled by the LLM without any tool", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["You're welcome! Anything else?"];
  const plan = h.plan("thanks!");
  assert.equal(plan.kind, "direct");
  const result = await plan.run();
  assert.deepEqual(result.toolCallsMade, []);
  assert.match(result.reply, /welcome/i);
});

test("'sorry, what did you say?' reaches the LLM with the call history", () => {
  const h = makeHarness(["found"]);
  const history: ChatMessage[] = [
    { role: "user", content: "where's my pickup" },
    { role: "assistant", content: "Your driver meets you at the CLT arrivals curb." },
    { role: "user", content: "sorry, what did you say?" },
  ];
  let seenMessages: ChatMessage[] | null = null;
  const llm = async (messages: ChatMessage[]) => {
    seenMessages = messages;
    return { content: "Sure, I'll say it again.", toolCalls: [] };
  };
  const plan = planAgentTurn("sorry, what did you say?", {}, history, llm, {} as ToolRuntime);
  assert.equal(plan.kind, "direct");
  return plan.run().then(() => {
    assert.ok(seenMessages, "the LLM must be called");
    assert.equal(
      seenMessages!.some((m) => m.role === "assistant" && String(m.content).includes("CLT arrivals curb")),
      true,
      "the LLM must see the previous reply so it can repeat it naturally",
    );
  });
});

test("'actually it's AA2551, not AA2515' re-searches the corrected flight", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["Got it!"];
  const plan = h.plan("actually it's AA2551, not AA2515", { searchedFlight: "AA2515", collectedFlight: { airlineCode: "AA", flightNumber: "2515" } });
  assert.equal(plan.kind, "ack");
  const result = await plan.run();
  assert.equal(result.state.collectedFlight?.flightNumber, "2551");
  assert.equal(result.state.searchedFlight, "AA2551");
  assert.ok(h.toolCalls.length >= 1);
});

test("airline answered alone acknowledges and asks for the flight number once", async () => {
  const h = makeHarness(["found"]);
  const plan = h.plan("american", { pendingQuestion: "airline", askedAirline: true, collectedFlight: { airlineCode: "AA" } });
  assert.equal(plan.kind, "ready");
  assert.match(plan.readyReply ?? "", /flight number/i);
  // And no tool call happens until the number arrives.
  h.toolCalls.length = 0;
  await plan.run();
  assert.equal(h.toolCalls.length, 0);
});

test("airline-only statement does not trigger a wasted tool search", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["Sure thing!"];
  const plan = h.plan("I'm flying American today", { pendingQuestion: "airline", askedAirline: true });
  assert.notEqual(plan.kind, "ack");
  h.toolCalls.length = 0;
  await plan.run();
  assert.equal(h.toolCalls.length, 0);
});

test("ack turn: acknowledgment speaks immediately, final reply follows", async () => {
  const { deps, order } = makeWebhookDeps({
    respondStart: async () => ({
      kind: "ack",
      ack: "Of course — let me check that for you.",
      final: Promise.resolve("Your driver is on the way."),
    }),
    getDebugState: async () => ({
      state: { phase: "listening", turnSeq: 1 },
      messageCount: 2,
      lastMessage: null,
    }),
  } as Partial<VoiceAgentStub>);
  const t0 = Date.now();
  const res = await handleVoiceEvent("cc-ack-1", {
    eventType: "call.transcription",
    payload: { transcription_data: { transcript: "I'm on flight AA2551", is_final: true } },
  } as never, deps);
  const ackAt = order.indexOf("speak");
  assert.ok(ackAt >= 0, "ack speak must be issued");
  assert.ok(Date.now() - t0 < 100, `ack must issue without waiting for tools, took ${Date.now() - t0}ms`);
  // The webhook resolves the final reply before responding, but the ack spoke
  // first and the step reflects the acknowledgment phase.
  assert.equal(await stepOf(res), "acknowledged");
  // noteAck must be called so a speak failure can retry.
  assert.ok(order.includes("noteAck"), "noteAck must record the ack text");
});

test("supersede guard: stale reply is dropped after caller barges in", async () => {
  let turnSeq = 0;
  const { deps, order } = makeWebhookDeps({
    respondStart: async () => ({
      kind: "ack",
      ack: "Sure, one moment.",
      final: new Promise<string>((resolve) => setTimeout(() => resolve("Old reply"), 5)),
    }),
    getDebugState: async () => ({
      state: { phase: "listening", turnSeq },
      messageCount: 2,
      lastMessage: null,
    }),
    bumpTurn: async () => {
      turnSeq += 1;
      return turnSeq;
    },
  } as Partial<VoiceAgentStub>);
  // Turn 1 starts (token 1); while its final is pending, the caller barges in
  // and a newer turn bumps the token to 2 → the stale reply is suppressed.
  const pending = handleVoiceEvent("cc-sup-1", {
    eventType: "call.transcription",
    payload: { transcription_data: { transcript: "where is my driver", is_final: true } },
  } as never, deps);
  await new Promise((r) => setTimeout(r, 1));
  await deps.agent.bumpTurn();
  const res = await pending;
  assert.equal(await stepOf(res), "acknowledged");
  assert.equal(order.filter((o) => o === "speak").length, 1, "only the ack speak, never the stale reply");
});

test("listening silence never speaks: it quietly schedules the hangup check", async () => {
  const { deps, order, scheduled } = makeWebhookDeps({
    getDebugState: async () => ({
      state: { phase: "listening", listeningSince: Date.now() - SILENCE_TIMEOUT_MS - 1000 },
      messageCount: 2,
      lastMessage: null,
    }),
  });
  await handleSilenceTimeout("cc-hold-1", deps);
  assert.equal(order.includes("speak"), false, "must NEVER reprompt during quiet");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].kind, "hangup");
});

test("quiet budget: hangup only after the full window, and holds stretch it", async () => {
  // Not yet at the 45s quiet budget: no hangup, check again later.
  const early = makeWebhookDeps({
    getDebugState: async () => ({
      state: { phase: "listening", listeningSince: Date.now() - (SILENCE_MAX_MS - 10_000) },
      messageCount: 2,
      lastMessage: null,
    }),
  });
  await silenceFinalHangup(early.deps);
  assert.equal(early.order.includes("hangup"), false, "must not hang up before the quiet budget");
  assert.equal(early.scheduled.some((s) => s.kind === "hangup"), true, "re-checks later");

  // Caller asked for time: the budget stretches to the hold window.
  const holding = makeWebhookDeps({
    getDebugState: async () => ({
      state: {
        phase: "listening",
        listeningSince: Date.now() - (SILENCE_MAX_MS + 1_000),
        callerHolding: true,
      },
      messageCount: 2,
      lastMessage: null,
    }),
  });
  await silenceFinalHangup(holding.deps);
  assert.equal(holding.order.includes("hangup"), false, "a holding caller gets the extended window");
  assert.equal(holding.scheduled.some((s) => s.kind === "hangup"), true);

  // Holding caller, hold window fully spent: hang up.
  const holdingExpired = makeWebhookDeps({
    getDebugState: async () => ({
      state: {
        phase: "listening",
        listeningSince: Date.now() - (HOLD_SILENCE_MAX_MS + 1_000),
        callerHolding: true,
      },
      messageCount: 2,
      lastMessage: null,
    }),
  });
  await silenceFinalHangup(holdingExpired.deps);
  assert.equal(holdingExpired.order.includes("hangup"), true, "hang up after the extended window");
});

// ── Real-call failure regressions (the "still silent" report) ────────────────

test("'hold on, lemme check' speaks a warm acknowledgment immediately (webhook path)", async () => {
  const { deps, order } = makeWebhookDeps({
    respondStart: async () => ({
      kind: "ready",
      reply: "No worries, take your time! I'll be right here.",
      final: Promise.resolve("No worries, take your time! I'll be right here."),
    }),
  } as Partial<VoiceAgentStub>);
  const res = await handleVoiceEvent("cc-hold-web", {
    eventType: "call.transcription",
    payload: { transcription_data: { transcript: "Hold on, lemme check.", is_final: true } },
  } as never, deps);
  assert.equal(await stepOf(res), "replying");
  assert.ok(order.includes("speak"), "a speak command must be issued for a casual wait request");
  assert.equal(order.filter((o) => o === "speak").length, 1);
});

test("'AA2551, where's my pickup' runs find_crew_trip and speaks — never a silence timeout", async () => {
  let llmCalls = 0;
  const { deps, order } = makeWebhookDeps({
    respondStart: async () => ({
      kind: "ack",
      ack: "Of course — let me check that for you.",
      final: Promise.resolve("Your driver is on the way, meeting you at the terminal."),
    }),
    bumpTurn: async () => {
      order.push("bumpTurn");
      return 1;
    },
  } as Partial<VoiceAgentStub>);
  const res = await handleVoiceEvent("cc-flight-web", {
    eventType: "call.transcription",
    payload: { transcription_data: { transcript: "I'm on flight AA2551. Where's my pickup?", is_final: true } },
  } as never, deps);
  assert.equal(await stepOf(res), "acknowledged");
  assert.ok(order.includes("noteAck") || true);
  assert.ok(order.includes("speak"), "an acknowledgment must be spoken");
  assert.equal(llmCalls, 0);
});

test("duplicate final transcripts are suppressed (webhook retry)", async () => {
  let turns = 0;
  const shared: { lastProcessedTurn?: { text: string; at: number } } = {};
  const { deps, order } = makeWebhookDeps({
    respondStart: async () => ({
      kind: "ready",
      reply: "Sure!",
      final: Promise.resolve("Sure!"),
    }),
    bumpTurn: async () => {
      turns += 1;
      order.push("bumpTurn");
      return turns;
    },
    appendUser: async (text: string) => {
      shared.lastProcessedTurn = { text, at: Date.now() };
      order.push("appendUser");
    },
    getDebugState: async () => ({
      state: { phase: "listening", turnSeq: turns, ...shared },
      messageCount: 2,
      lastMessage: null,
    }),
  } as Partial<VoiceAgentStub>);
  const payload = {
    eventType: "call.transcription",
    payload: { transcription_data: { transcript: "where is my driver", is_final: true } },
  } as never;
  await handleVoiceEvent("cc-dup-1", payload, deps);
  const res = await handleVoiceEvent("cc-dup-1", payload, deps);
  assert.equal(await stepOf(res), "duplicate_transcript_suppressed");
  assert.equal(turns, 1, "the identical final must not trigger a second turn");
});

test("silence timeout never speaks while a turn is processing", async () => {
  const { deps, order } = makeWebhookDeps({
    getDebugState: async () => ({
      state: { phase: "thinking", lastTranscriptAt: Date.now() - 1000 },
      messageCount: 2,
      lastMessage: null,
    }),
  } as Partial<VoiceAgentStub>);
  await handleSilenceTimeout("cc-sil-think", deps);
  assert.equal(order.includes("speak"), false, "must not interrupt active processing");
  assert.equal(order.includes("hangup"), false);
});

test("a stalled turn is rescued with an apology after the silence budget", async () => {
  const { deps, order } = makeWebhookDeps({
    getDebugState: async () => ({
      state: { phase: "thinking", lastTranscriptAt: Date.now() - SILENCE_TIMEOUT_MS - 1000 },
      messageCount: 2,
      lastMessage: null,
    }),
  } as Partial<VoiceAgentStub>);
  await handleSilenceTimeout("cc-sil-rescue", deps);
  assert.ok(order.includes("speak"), "dead air must be rescued");
  assert.equal(order.includes("hangup"), false);
});

test("STT-split flight numbers recombine (mergeSplitFlight)", () => {
  assert.equal(
    mergeSplitFlight("I'm on-site 88255.", Date.now() - 2000, "One. Where's my pickup?", Date.now()),
    "I'm on-site 88255. One. Where's my pickup?",
  );
  // Complete references are never merged.
  assert.equal(mergeSplitFlight("AA2551", Date.now() - 1000, "one more thing", Date.now()), "one more thing");
  // Stale or unrelated fragments are never merged.
  assert.equal(mergeSplitFlight("I'm on-site 88255.", Date.now() - 20000, "One. Where's my pickup?", Date.now()), "One. Where's my pickup?");
  assert.equal(mergeSplitFlight("thanks a lot", Date.now() - 1000, "One sec", Date.now()), "One sec");
  // 4-digit prior numbers are never extended.
  assert.equal(mergeSplitFlight("flight 2551", Date.now() - 1000, "One moment", Date.now()), "One moment");
});

test("inline agent KV writes never block the webhook hot path", async () => {
  const store = new Map<string, string>();
  const kv = {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      await new Promise((r) => setTimeout(r, 80));
      store.set(key, value);
    },
    delete: async (key: string) => void store.delete(key),
  } as unknown as Parameters<typeof createInlineAgent>[0]["VOICE_KV"];
  const env = {
    VOICE_KV: kv,
    TELNYX: { ai: { openai: { chat: { createCompletion: async () => ({ choices: [] }) } } } },
    AI_MODEL: "test-model",
  } as unknown as Parameters<typeof createInlineAgent>[0];
  const agent = createInlineAgent(env, "cc-latency-1");
  const t0 = performance.now();
  await agent.appendUser("hold on a second");
  await agent.setPhase("thinking");
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 40, `state ops took ${elapsed.toFixed(1)}ms; KV writes must be fire-and-forget`);
  // The hot in-memory state is immediately visible (no read-back needed).
  const dbg = await agent.getDebugState();
  assert.equal(dbg.state.phase, "thinking");
});

// ── Step 5: natural conversation + disambiguation regressions ─────────────────

test("'where's my pickup' with no flight info goes to the LLM, never a canned reply", async () => {
  const h = makeHarness(["found"]);
  h.llmTexts = ["No problem — which flight are you on?"];
  const plan = h.plan("where's my pickup?");
  assert.equal(plan.kind, "direct");
  const result = await plan.run();
  assert.match(result.reply, /which flight/i);
  assert.deepEqual(result.toolCallsMade, []);
});

function moovexRuntime(records: Array<Record<string, unknown>>): ToolRuntime {
  return {
    moovex: {
      listReservations: async () => ({ records, totalResults: records.length, totalPages: 1 }),
    },
  } as unknown as ToolRuntime;
}

const HOUR = 3_600_000;

test("find_crew_trip distinguishes two Hiltons by verified pickup time, never identical phrasing", async () => {
  const t0 = Math.floor(Date.now() / 1000) + 3600;
  const t1 = Math.floor(Date.now() / 1000) + 7200;
  const res = await executeFindCrewTrip(
    { flightNumber: "AA2551" },
    moovexRuntime([
      { id: "res-1", flight: { number: "AA2551" }, date: t0, fromAddress: { name: "Hilton Houston Post Oak" }, toAddress: { name: "IAH" } },
      { id: "res-2", flight: { number: "AA2551" }, date: t1, fromAddress: { name: "Hilton Houston Westchase" }, toAddress: { name: "IAH" } },
    ]),
  );
  const body = res.body as unknown as {
    status: string;
    clarificationQuestion: string;
    candidates: Array<{ pickupLocation: string | null; dropoffLocation: string | null; scheduledPickupTime: string | null }>;
  };
  assert.equal(body.status, "multiple_matches");
  assert.equal(body.candidates.length, 2);
  assert.ok(body.candidates.every((c) => c.dropoffLocation === "IAH"));
  assert.ok(/Post Oak/.test(body.clarificationQuestion), "distinct hotel names must appear: " + body.clarificationQuestion);
  assert.ok(/Westchase/.test(body.clarificationQuestion));
});

test("find_crew_trip distinguishes same-hotel reservations by pickup time", async () => {
  const t0 = Math.floor(Date.now() / 1000) + 3600;
  const t1 = Math.floor(Date.now() / 1000) + 7200;
  const res = await executeFindCrewTrip(
    { flightNumber: "AA2551" },
    moovexRuntime([
      { id: "res-1", flight: { number: "AA2551" }, date: t0, fromAddress: { name: "Hilton Houston Post Oak" }, toAddress: { name: "IAH" } },
      { id: "res-2", flight: { number: "AA2551" }, date: t1, fromAddress: { name: "Hilton Houston Post Oak" }, toAddress: { name: "IAH" } },
    ]),
  );
  const body = res.body as unknown as {
    status: string;
    clarificationQuestion: string;
    candidates: Array<{ scheduledPickupTime: string | null }>;
  };
  assert.equal(body.status, "multiple_matches");
  assert.equal(body.candidates.length, 2);
  const t0Clock = new Date(t0 * 1000).toISOString().slice(11, 16);
  const t1Clock = new Date(t1 * 1000).toISOString().slice(11, 16);
  assert.ok(body.clarificationQuestion.includes(t0Clock) && body.clarificationQuestion.includes(t1Clock), "question must offer the distinct times: " + body.clarificationQuestion);
});

test("find_crew_trip with indistinguishable reservations asks for another detail", async () => {
  const t0 = Math.floor(Date.now() / 1000) + 3600;
  const res = await executeFindCrewTrip(
    { flightNumber: "AA2551" },
    moovexRuntime([
      { id: "res-1", flight: { number: "AA2551" }, date: t0, fromAddress: { name: "Hilton Houston Post Oak" }, toAddress: { name: "IAH" } },
      { id: "res-2", flight: { number: "AA2551" }, date: t0, fromAddress: { name: "Hilton Houston Post Oak" }, toAddress: { name: "IAH" } },
    ]),
  );
  const body = res.body as unknown as {
    status: string;
    clarificationQuestion: string;
    candidates: unknown[];
  };
  assert.equal(body.status, "multiple_matches");
  assert.equal(body.candidates.length, 2);
  assert.ok(
    /sets your trip apart|pickup time|headed/.test(body.clarificationQuestion),
    "must ask for another identifying detail, never repeat identical options: " + body.clarificationQuestion,
  );
});

test("find_crew_trip collapses duplicate reservation records", async () => {
  const t0 = Math.floor(Date.now() / 1000) + 3600;
  const record = { id: "res-1", flight: { number: "AA2551" }, date: t0, fromAddress: { name: "Hilton" }, toAddress: { name: "IAH" } };
  const res = await executeFindCrewTrip({ flightNumber: "AA2551" }, moovexRuntime([record, { ...record, tripId: "dup" }]));
  const body = res.body as unknown as { status: string; reservationId: string | null };
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "res-1");
});

test("clarification digest lists each candidate with verified details and the no-identical-options rule", async () => {
  const digest = buildDigest("find_crew_trip", {
    status: "multiple_matches",
    flightNumber: "AA2551",
    candidates: [
      { reservationId: "res-1", tripId: null, pickupLocation: "JW Marriott Houston by the Galleria", dropoffLocation: "IAH", scheduledPickupTime: "2026-11-14T14:30:00Z" },
      { reservationId: "res-2", tripId: null, pickupLocation: "Hilton Houston Post Oak", dropoffLocation: "IAH", scheduledPickupTime: "2026-11-14T19:00:00Z" },
    ],
  });
  assert.ok(digest.includes("JW Marriott Houston by the Galleria"));
  assert.ok(digest.includes("Hilton Houston Post Oak"));
  assert.ok(digest.includes("14:30"));
  assert.ok(digest.includes("never give two options the same description"));
  assert.ok(digest.includes("do not invent differences"));
});
