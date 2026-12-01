// Unit tests for the inline (KV-backed) voice agent — the fallback backend
// used when the actor service cannot persist per-call snapshots.
// All storage and LLM calls are in-memory stubs; no network.
import test from "node:test";
import assert from "node:assert/strict";
import { createInlineAgent, inlineCallKey, type KvNamespaceLike } from "../src/voice/inline-agent.ts";
import type { ChatMessage } from "../src/voice/conversation.ts";
import type { ToolRuntime } from "../src/tools/types.ts";
import { GREETING } from "../src/voice/prompts.ts";

/** Minimal in-memory KV namespace. */
function makeKv(): KvNamespaceLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => void store.set(key, value),
    delete: async (key) => void store.delete(key),
  };
}

/** TELNYX binding stub: scripted OpenAI-style completions per call. */
function makeTelnyx(responses: Array<{ content?: string; toolCalls?: unknown[] }>) {
  let i = 0;
  return {
    ai: {
      openai: {
        chat: {
          createCompletion: async () => {
            const r = responses[Math.min(i++, responses.length - 1)];
            return {
              choices: [
                { message: { content: r.content ?? "", tool_calls: r.toolCalls ?? [] } },
              ],
            };
          },
        },
      },
    },
  };
}

function makeEnv(kv: KvNamespaceLike, telnyx: unknown) {
  return {
    VOICE_KV: kv,
    TELNYX: telnyx,
    AI_MODEL: "test-model",
  } as unknown as Parameters<typeof createInlineAgent>[0];
}

test("inline agent stores per-call state in KV under the call key", async () => {
  const kv = makeKv();
  const agent = createInlineAgent(makeEnv(kv, makeTelnyx([])), "cc-inline-1");
  await agent.recordStart("CC", "+15550001111", "+15550002222");
  const record = JSON.parse(kv.store.get(inlineCallKey("cc-inline-1")) ?? "{}") as Record<string, unknown>;
  assert.equal(record.callControlId, "cc-inline-1");
  assert.equal(record.from, "+15550001111");
  assert.equal(record.phase, "answering");
});

test("phase transitions and listening timestamp persist", async () => {
  const kv = makeKv();
  const agent = createInlineAgent(makeEnv(kv, makeTelnyx([])), "cc-inline-2");
  await agent.setPhase("greeting");
  await agent.setPhase("listening");
  const record = JSON.parse(kv.store.get(inlineCallKey("cc-inline-2")) ?? "{}") as Record<string, unknown>;
  assert.equal(record.phase, "listening");
  assert.ok(typeof record.listeningSince === "number");
});

test("appendUser + respond runs the LLM loop and stores history", async () => {
  const kv = makeKv();
  const stubRuntime = {
    moovex: {
      listReservations: async () => ({
        records: [
          {
            id: "res-1",
            flight: { number: "AA639" },
            date: Math.floor(Date.now() / 1000) + 3600,
            fromAddress: { name: "Hotel Lobby" },
            toAddress: { name: "CLT Airport" },
          },
        ],
        totalResults: 1,
        totalPages: 1,
      }),
    },
    icabbi: {},
    tripStatus: { getCombinedTripStatus: async () => ({}) },
  } as unknown as ToolRuntime;
  const env = {
    VOICE_KV: kv,
    TELNYX: makeTelnyx([{ content: "Your ride is scheduled for tonight." }]),
    AI_MODEL: "test-model",
    VOICE_TOOL_RUNTIME: stubRuntime,
  } as unknown as Parameters<typeof createInlineAgent>[0];
  const agent = createInlineAgent(env, "cc-inline-3");
  await agent.appendUser("I'm on flight AA 639");
  const reply = await agent.respond();
  assert.match(reply, /scheduled for tonight/);
  const record = JSON.parse(kv.store.get(inlineCallKey("cc-inline-3")) ?? "{}") as {
    history: ChatMessage[];
    recentReplies: string[];
    turnCount: number;
  };
  assert.equal(record.history.length, 2);
  assert.equal(record.history[0].role, "user");
  assert.equal(record.history[1].role, "assistant");
  assert.equal(record.recentReplies.length, 1);
  assert.equal(record.turnCount, 1);
});

test("respond speaks a graceful retry prompt when the LLM fails — no technical details", async () => {
  const kv = makeKv();
  const failing = {
    ai: {
      openai: {
        chat: {
          createCompletion: async () => {
            throw new Error("backend 500: quota exceeded for model zai-org/GLM-5.2");
          },
        },
      },
    },
  };
  const agent = createInlineAgent(
    makeEnv(kv, failing as never),
    "cc-inline-llmfail",
  );
  await agent.appendUser("I'm on flight AA2551, where's my pickup?");
  const reply = await agent.respond();
  // The turn engine's deterministic fallback: honest, short, no stack traces
  // or model names.
  assert.ok(!/500|GLM|quota|Error/i.test(reply), `must not leak internals: ${reply}`);
  assert.ok(reply.length > 0);
});

test("echo detection matches the agent's own recent replies", async () => {  const kv = makeKv();
  const agent = createInlineAgent(
    makeEnv(kv, makeTelnyx([{ content: GREETING }])),
    "cc-inline-4",
  );
  await agent.appendUser("x");
  await agent.respond(); // stores GREETING as recent reply
  // A realistic STT capture of the agent's own TTS output.
  assert.equal(
    await agent.isOwnSpeech("thanks for calling 654 global crew transportation how can i help you today"),
    true,
  );
  assert.equal(await agent.isOwnSpeech("I am at the Delta baggage claim now"), false);
});

test("getDebugState reports phase, message count, and last message", async () => {
  const kv = makeKv();
  const agent = createInlineAgent(
    makeEnv(kv, makeTelnyx([{ content: "On my way." }])),
    "cc-inline-5",
  );
  await agent.recordStart("CC", "+15550001111", "+15550002222");
  await agent.appendUser("status please");
  await agent.respond();
  const dbg = await agent.getDebugState();
  assert.equal(dbg.messageCount, 2);
  assert.equal((dbg.lastMessage as ChatMessage).role, "assistant");
  assert.equal(dbg.state.phase, "answering"); // recordStart set the phase
});

test("finishCall marks the call done", async () => {
  const kv = makeKv();
  const agent = createInlineAgent(makeEnv(kv, makeTelnyx([])), "cc-inline-6");
  await agent.recordStart("CC", "+15550001111", "+15550002222");
  await agent.finishCall();
  const record = JSON.parse(kv.store.get(inlineCallKey("cc-inline-6")) ?? "{}") as Record<string, unknown>;
  assert.equal(record.phase, "done");
  assert.ok(typeof record.endedAt === "number");
});

test("recordEvent appends and trims the event log", async () => {
  const kv = makeKv();
  const agent = createInlineAgent(makeEnv(kv, makeTelnyx([])), "cc-inline-7");
  for (let i = 0; i < 60; i++) {
    await agent.recordEvent({ eventType: "e" + i, at: i, payloadSummary: String(i) });
  }
  const record = JSON.parse(kv.store.get(inlineCallKey("cc-inline-7")) ?? "{}") as {
    events: Array<{ eventType: string }>;
  };
  assert.equal(record.events.length, 50);
  assert.equal(record.events[0].eventType, "e10");
});
