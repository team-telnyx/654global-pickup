// Unit tests for the Step 4B voice agent:
//   - webhook event → call-action mapping (handleVoiceEvent, silence timeouts)
//   - conversation tool-call loop (runConversationTurn with a stubbed LLM)
//
// All I/O is injected; no network, no actors. Real API behavior is verified
// separately by scripts/test-*.ts live runs.
import test from "node:test";
import assert from "node:assert/strict";
import {
  handleVoiceEvent,
  handleSilenceTimeout,
  silenceFinalHangup,
  type VoiceAgentStub,
  type VoiceDeps,
  type VoiceEvent,
} from "../src/voice/webhook.ts";
import { GREETING, SILENCE_TIMEOUT_MS } from "../src/voice/prompts.ts";
import { runConversationTurn, extractReply, extractToolCalls, type LlmCall } from "../src/voice/conversation.ts";
import type { ToolRuntime } from "../src/tools/types.ts";

// ── stubs ─────────────────────────────────────────────────────────────────────

function makeCallRecorder() {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const record = (name: string) => (...args: unknown[]) => {
    calls.push({ name, args });
    return Promise.resolve({ ok: true } as never);
  };
  return { calls, record };
}

type DepsOverride = { agent?: Partial<VoiceAgentStub> } & Partial<Omit<VoiceDeps, "agent">>;

function makeDeps(overrides: DepsOverride = {}): { deps: VoiceDeps; calls: Array<{ name: string; args: unknown[] }>; scheduled: Array<{ kind: string; delayMs: number }> } {
  const { calls, record } = makeCallRecorder();
  const scheduled: Array<{ kind: string; delayMs: number }> = [];
  const agent = {
    recordStart: record("recordStart"),
    setPhase: record("setPhase"),
    appendUser: record("appendUser"),
    respond: async () => "Your driver is on the way.",
    respondStart: async () => ({ kind: "ready" as const, reply: "Your driver is on the way.", final: Promise.resolve("Your driver is on the way.") }),
    bumpTurn: async () => {
      calls.push({ name: "bumpTurn", args: [] });
      return 1;
    },
    noteAck: record("noteAck") as unknown as (text: string) => Promise<void>,
    setCallerHolding: record("setCallerHolding") as unknown as (holding: boolean) => Promise<void>,
    finishCall: record("finishCall"),
    recordEvent: async () => undefined,
    isOwnSpeech: async () => false,
    markSpeakRetried: async () => true,
    markTranscriptionStarted: async () => true,
    getDebugState: async () => ({
      state: { phase: "listening", listeningSince: 1, turnSeq: 1 },
      messageCount: 1,
      lastMessage: null,
    }),
    ...(overrides.agent ?? {}),
  };
  const actions = {
    answer: record("answer"),
    speak: record("speak"),
    stopSpeaking: record("stopSpeaking"),
    startTranscription: record("startTranscription"),
    stopTranscription: record("stopTranscription"),
    hangup: record("hangup"),
  };
  const deps: VoiceDeps = {
    actions,
    scheduleSilenceCheck: (kind: "reprompt" | "hangup", delayMs: number) => {
      scheduled.push({ kind, delayMs });
    },
    ...(overrides as Partial<VoiceDeps>),
    agent,
  };
  return { deps, calls, scheduled };
}

const speakArgs = (calls: Array<{ name: string; args: unknown[] }>, name: string): unknown[][] =>
  calls.filter((c) => c.name === name).map((c) => c.args) as unknown[][];

const speakText = (calls: Array<{ name: string; args: unknown[] }>, name: string): string[] =>
  speakArgs(calls, name).map((a) => String(a[0]));

const speakStage = (calls: Array<{ name: string; args: unknown[] }>, name: string): string[] =>
  speakArgs(calls, name).map((a) => String(a[1]));

function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64");
}

async function stepOf(res: Response): Promise<string> {
  const body = (await res.json()) as { step?: unknown };
  return String(body.step ?? "");
}

// ── webhook event mapping ─────────────────────────────────────────────────────

test("call.initiated records the call and answers", async () => {
  const { deps, calls } = makeDeps();
  const event: VoiceEvent = { eventType: "call.initiated", payload: { from: "+15550001", to: "+15550002" } };
  const res = await handleVoiceEvent("cc-1", event, deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await stepOf(res), "answering");
  assert.deepEqual(speakArgs(calls, "recordStart")[0], ["cc-1", "+15550001", "+15550002"]);
  assert.equal(calls.some((c) => c.name === "answer"), true);
});

test("call.answered speaks the greeting", async () => {
  const { deps, calls } = makeDeps();
  const res = await handleVoiceEvent("cc-1", { eventType: "call.answered", payload: {} }, deps);
  assert.equal(await stepOf(res), "greeting");
  const speaks = speakText(calls, "speak");
  assert.equal(speaks.length, 1);
  assert.equal(speaks[0], GREETING);
  assert.equal(speakStage(calls, "speak")[0], "greeting");
});

test("call.speak.ended (greeting stage) starts transcription and schedules the silence check", async () => {
  const { deps, calls, scheduled } = makeDeps();
  const payload = { client_state: b64({ speak_stage: "greeting" }) };
  const res = await handleVoiceEvent("cc-1", { eventType: "call.speak.ended", payload }, deps);
  assert.equal(await stepOf(res), "listening");
  assert.equal(calls.some((c) => c.name === "startTranscription"), true);
  assert.deepEqual(scheduled, [{ kind: "reprompt", delayMs: SILENCE_TIMEOUT_MS }]);
});

test("call.speak.ended without a known speak_stage is ignored", async () => {
  const { deps, calls } = makeDeps();
  const res = await handleVoiceEvent("cc-1", { eventType: "call.speak.ended", payload: {} }, deps);
  assert.equal(await stepOf(res), "ignored_speak_ended");
  assert.equal(calls.some((c) => c.name === "startTranscription"), false);
});

test("final transcription runs a turn and speaks the reply", async () => {
  const { deps, calls } = makeDeps();
  const payload = {
    transcription_data: { transcript: "I'm on flight AA 639", is_final: true },
  };
  const res = await handleVoiceEvent("cc-1", { eventType: "call.transcription", payload }, deps);
  assert.equal(await stepOf(res), "replying");
  assert.deepEqual(speakArgs(calls, "appendUser")[0], ["I'm on flight AA 639"]);
  const speaks = speakText(calls, "speak");
  assert.equal(speaks.length, 1);
  assert.equal(speaks[0], "Your driver is on the way.");
  assert.equal(speakStage(calls, "speak")[0], "reply");
  // Transcription runs continuously: the turn path must NOT stop it.
  assert.equal(calls.some((c) => c.name === "stopTranscription"), false);
});

test("barge-in during replying stops playback and does not repeat the reply", async () => {
  const { deps, calls } = makeDeps({
    agent: {
      getDebugState: async () => ({
        state: { phase: "replying" },
        messageCount: 2,
        lastMessage: null,
      }),
      respond: async () => "Got it — let me check that new flight.",
    },
  });
  const payload = { transcription_data: { transcript: "wait actually my flight changed", is_final: true } };
  const res = await handleVoiceEvent("cc-1", { eventType: "call.transcription", payload }, deps);
  assert.equal(await stepOf(res), "replying");
  assert.equal(calls.some((c) => c.name === "stopSpeaking"), true);
  // The turn still runs: appendUser then speak the new reply.
  assert.equal(calls.some((c) => c.name === "appendUser"), true);
  assert.equal(calls.some((c) => c.name === "speak"), true);
});

test("agent's own speech echo is filtered out", async () => {
  const { deps, calls } = makeDeps({
    agent: { isOwnSpeech: async () => true },
  });
  const payload = { transcription_data: { transcript: "how can I help you today", is_final: true } };
  const res = await handleVoiceEvent("cc-1", { eventType: "call.transcription", payload }, deps);
  assert.equal(await stepOf(res), "filtered_own_speech");
  assert.equal(calls.some((c) => c.name === "speak"), false);
});

test("interim (non-final) transcripts are accumulated, not answered", async () => {
  const { deps, calls } = makeDeps();
  const payload = { transcription_data: { transcript: "what's my", is_final: false } };
  const res = await handleVoiceEvent("cc-1", { eventType: "call.transcription", payload }, deps);
  assert.equal(await stepOf(res), "transcription_accumulated");
  assert.equal(calls.some((c) => c.name === "appendUser"), false);
  assert.equal(calls.some((c) => c.name === "speak"), false);
});

test("transcription outside listening phase is ignored", async () => {
  const { deps, calls } = makeDeps({
    agent: {
      getDebugState: async () => ({
        state: { phase: "done" },
        messageCount: 2,
        lastMessage: null,
      }),
    },
  });
  const payload = { transcription_data: { transcript: "hello are you there", is_final: true } };
  const res = await handleVoiceEvent("cc-1", { eventType: "call.transcription", payload }, deps);
  assert.equal(await stepOf(res), "ignored_transcription");
  assert.equal(calls.some((c) => c.name === "speak"), false);
});

test("respond() failure speaks a graceful retry prompt instead of raw errors", async () => {
  const { deps, calls } = makeDeps();
  (deps.agent as unknown as { respondStart: () => Promise<{ kind: string; final: Promise<string> }> }).respondStart =
    async () => ({ kind: "direct", final: Promise.reject(new Error("LLM timeout after 12000ms")) });
  const payload = { transcription_data: { transcript: "where is my driver", is_final: true } };
  const res = await handleVoiceEvent("cc-1", { eventType: "call.transcription", payload }, deps);
  assert.equal(await stepOf(res), "processing");
  const speaks = speakText(calls, "speak");
  assert.match(speaks[0], /Sorry/);
  assert.doesNotMatch(speaks[0], /timeout|Error|LLM/);
});

test("call.hangup finishes the call", async () => {
  const { deps, calls } = makeDeps();
  const res = await handleVoiceEvent("cc-1", { eventType: "call.hangup", payload: {} }, deps);
  assert.equal(await stepOf(res), "hungup");
  assert.equal(calls.some((c) => c.name === "finishCall"), true);
});

test("unknown events are no-ops", async () => {
  const { deps, calls } = makeDeps();
  const res = await handleVoiceEvent("cc-1", { eventType: "call.queue.position", payload: {} }, deps);
  assert.equal(await stepOf(res), "noop");
  assert.equal(calls.some((c) => c.name === "speak"), false);
});

test("failed answer surfaces a structured error envelope", async () => {
  const { deps } = makeDeps();
  (deps.actions as unknown as { answer: () => Promise<{ ok: boolean; status?: number; error?: string }> }).answer =
    async () => ({ ok: false, status: 400, error: "bad request" });
  const res = await handleVoiceEvent("cc-1", { eventType: "call.initiated", payload: {} }, deps);
  const body = (await res.json()) as { step: string; status: number; error: string };
  assert.equal(body.step, "answer");
  assert.equal(body.status, 400);
  assert.equal(body.error, "bad request");
});

// ── silence handling ──────────────────────────────────────────────────────────

test("silence never speaks a reprompt; it only schedules the hangup check", async () => {
  const { deps, calls, scheduled } = makeDeps();
  await handleSilenceTimeout("cc-1", deps);
  const speaks = speakText(calls, "speak");
  assert.equal(speaks.length, 0, "no proactive reprompt may be spoken");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].kind, "hangup");
});

test("fresh listening window does not trigger the hangup check", async () => {
  const { deps, calls, scheduled } = makeDeps({
    agent: {
      getDebugState: async () => ({
        state: { phase: "listening", listeningSince: Date.now() },
        messageCount: 1,
        lastMessage: null,
      }),
    },
  });
  await handleSilenceTimeout("cc-1", deps);
  assert.equal(calls.some((c) => c.name === "speak"), false);
  assert.equal(scheduled.length, 0);
});

test("final silence hangup only fires after the full quiet budget", async () => {
  const { deps, calls } = makeDeps();
  await silenceFinalHangup(deps);
  assert.equal(calls.some((c) => c.name === "hangup"), true);

  const fresh = makeDeps({
    agent: {
      getDebugState: async () => ({
        state: { phase: "listening", listeningSince: Date.now() },
        messageCount: 1,
        lastMessage: null,
      }),
    },
  });
  await silenceFinalHangup(fresh.deps);
  assert.equal(fresh.calls.some((c) => c.name === "hangup"), false);
});

// ── conversation loop ─────────────────────────────────────────────────────────

function llmFromResponses(responses: Array<{ content?: string; toolCalls?: Array<{ id: string; name: string; arguments: string }> }>): LlmCall {
  let i = 0;
  return async () => {
    const r = responses[Math.min(i++, responses.length - 1)];
    return { content: r.content ?? "", toolCalls: r.toolCalls ?? [] };
  };
}

const stubRuntime = {
  moovex: {} as never,
  icabbi: {} as never,
  tripStatus: {} as never,
} as unknown as ToolRuntime;

test("extractReply/extractToolCalls parse an OpenAI-style completion", () => {
  const response = {
    choices: [
      {
        message: {
          content: "Your driver is on the way.",
          tool_calls: [
            { id: "c1", function: { name: "find_crew_trip", arguments: '{"flightNumber":"AA639"}' } },
            { id: null, function: { name: "get_trip_status", arguments: "not json" } },
            { function: { name: "" } },
          ],
        },
      },
    ],
  };
  assert.equal(extractReply(response), "Your driver is on the way.");
  const calls = extractToolCalls(response);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, "find_crew_trip");
  assert.equal(calls[1].id, "call_1");
  // Non-JSON arguments pass through as-is; the tool executor returns
  // invalid_params when it fails to parse them.
  assert.equal(calls[1].arguments, "not json");
  assert.deepEqual(extractReply({ choices: [] }), "");
  assert.deepEqual(extractToolCalls(undefined), []);
});

test("direct reply with no tool calls returns in one round", async () => {
  const result = await runConversationTurn(
    [{ role: "user", content: "hello" }],
    llmFromResponses([{ content: "Hi! How can I help?" }]),
    stubRuntime,
  );
  assert.equal(result.reply, "Hi! How can I help?");
  assert.equal(result.roundsUsed, 1);
  assert.deepEqual(result.toolCallsMade, []);
});

test("tool call executes against the runtime and feeds the result back", async () => {
  const llmCall = llmFromResponses([
    { toolCalls: [{ id: "t1", name: "find_crew_trip", arguments: '{"flightNumber":"AA639"}' }] },
    { content: "Your ride is scheduled for 10:30 pm." },
  ]);
  const toolCallsSeen: string[] = [];
  const toolsSeen: unknown[][] = [];
  const llmSpy: LlmCall = async (messages, tools) => {
    toolsSeen.push(tools);
    toolCallsSeen.push(messages.map((m) => m.role).join(","));
    return llmCall(messages, tools);
  };
  const result = await runConversationTurn([{ role: "user", content: "flight A A 6 3 9" }], llmSpy, stubRuntime);
  assert.equal(result.roundsUsed, 2);
  assert.deepEqual(result.toolCallsMade, ["find_crew_trip"]);
  assert.equal(result.reply, "Your ride is scheduled for 10:30 pm.");
  // First round carried tools; second round still has tools (one more allowed).
  assert.equal(toolsSeen[0].length, 3);
  // The tool role message made it into the follow-up request.
  assert.ok(toolCallsSeen[1].includes("tool"));
});

test("unknown tool name is surfaced to the model as a structured error", async () => {
  const llmCall = llmFromResponses([
    { toolCalls: [{ id: "x", name: "cancel_booking", arguments: "{}" }] },
    { content: "I can't change bookings on this line." },
  ]);
  const result = await runConversationTurn([{ role: "user", content: "cancel my ride" }], llmCall, stubRuntime);
  assert.deepEqual(result.toolCallsMade, ["cancel_booking"]);
  assert.equal(result.roundsUsed, 2);
});

test("exhausting tool rounds forces a final no-tools summary call", async () => {
  let callsWithTools = 0;
  const llmCall: LlmCall = async (_messages, tools) => {
    if (tools.length > 0) {
      callsWithTools++;
      return { content: "", toolCalls: [{ id: `c${callsWithTools}`, name: "get_trip_status", arguments: '{"tripId":"1"}' }] };
    }
    return { content: "Let me connect you with dispatch assistance.", toolCalls: [] };
  };
  const result = await runConversationTurn([{ role: "user", content: "status?" }], llmCall, stubRuntime);
  assert.equal(result.roundsUsed, 2); // MAX_TOOL_ROUNDS + 1
  assert.equal(result.reply, "Let me connect you with dispatch assistance.");
});

test("parseInlineToolCalls extracts GLM text-form tool calls and strips them", async () => {
  const { parseInlineToolCalls, stripToolTokens } = await import("../src/voice/conversation.ts");
  const token = (n: string) => "<" + n + ">";
  const raw = [
    token("tool_call") + "get_pickup_instructions",
    '{"airportCode": "TYS"}',
    token("tool_call_end"),
    "Your pickup is at the Ground Transportation area.",
  ].join("");
  const parsed = parseInlineToolCalls(raw);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, "get_pickup_instructions");
  assert.equal(parsed.toolCalls[0].arguments, '{"airportCode": "TYS"}');
  assert.equal(parsed.content, "Your pickup is at the Ground Transportation area.");

  // Unbalanced trailing token is stripped too.
  assert.equal(stripToolTokens("Answer text " + token("tool_call") + "find_crew_trip"), "Answer text");
});

test("parses GLM native token-form tool calls with arg_key chunks", async () => {
  const { parseInlineToolCalls, stripToolTokens } = await import("../src/voice/conversation.ts");
  const token = (n: string) => "<" + n + ">";
  const raw =
    token("tool_call") + "find_crew_trip" +
    token("arg_key") + "flightNumber" + token("/arg_key") + token("arg_value") + "DL2571" +
    token("tool_call_end") +
    "Your pickup is at 10:32 pm.";
  const parsed = parseInlineToolCalls(raw);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, "find_crew_trip");
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].arguments), { flightNumber: "DL2571" });
  assert.equal(parsed.content, "Your pickup is at 10:32 pm.");
  assert.equal(stripToolTokens("Here is the update " + token("tool_call") + "get_trip_status"), "Here is the update");
});

test("conversation loop executes text-form tool calls and returns a clean reply", async () => {
  const token = (n: string) => "<" + n + ">";
  const llmCall = llmFromResponses([
    // Round 1: model "forgets" structured tool_calls and leaks the token form
    { content: token("tool_call") + "find_crew_trip" + '{"flightNumber": "DL2571"}' },
    // Round 2: final answer
    { content: "Your pickup is at 10:32 pm at the Ground Transportation area." },
  ]);
  const result = await runConversationTurn(
    [{ role: "user", content: "the later one, 2232" }],
    llmCall,
    stubRuntime,
  );
  assert.deepEqual(result.toolCallsMade, ["find_crew_trip"]);
  assert.equal(result.roundsUsed, 2);
  assert.equal(result.reply, "Your pickup is at 10:32 pm at the Ground Transportation area.");
});

test("reply with only a leaked tool token and no calls falls back cleanly", async () => {
  const token = (n: string) => "<" + n + ">";
  const llmCall = llmFromResponses([
    { content: token("tool_call") + "find_crew_trip" + '{"flightNumber":"AA639"}' },
    { content: "" },
  ]);
  const result = await runConversationTurn([{ role: "user", content: "hi" }], llmCall, stubRuntime);
  assert.deepEqual(result.toolCallsMade, ["find_crew_trip"]);
  assert.match(result.reply, /Sorry|checking/);
});

test("empty final content falls back to a spoken retry prompt", async () => {
  const llmCall = llmFromResponses([{ content: "   " }]);
  const result = await runConversationTurn([{ role: "user", content: "hello?" }], llmCall, stubRuntime);
  assert.match(result.reply, /Sorry/);
});

test("executeVoiceTool returns structured upstream errors instead of throwing", async () => {
  const { executeVoiceTool } = await import("../src/voice/tools.ts");
  const failingRuntime = {
    ...stubRuntime,
    tripStatus: {} as never,
  } as unknown as ToolRuntime;
  const result = await executeVoiceTool("get_trip_status", '{"reservationId":"1"}', failingRuntime);
  assert.ok(result);
  assert.equal(result.isError, true);
  const body = result.body as { error?: { code?: string }; status?: string };
  assert.ok(body.error || body.status);
});

test("executeVoiceTool rejects malformed JSON arguments with invalid_params", async () => {
  const { executeVoiceTool } = await import("../src/voice/tools.ts");
  const result = await executeVoiceTool("find_crew_trip", "not json", stubRuntime);
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.equal((result.body as { error: { code: string } }).error.code, "invalid_params");
});

test("executeVoiceTool returns undefined for unknown tool names", async () => {
  const { executeVoiceTool } = await import("../src/voice/tools.ts");
  assert.equal(await executeVoiceTool("no_such_tool", "{}", stubRuntime), undefined);
});
