// Voice conversation turn loop (Step 4B): STT transcript → LLM (with function
// tools) → spoken reply text.
//
// The loop calls the Telnyx AI completion API through an injected `llmCall`
// function so unit tests run entirely offline. Responses are parsed
// defensively: the SDK types the completion body as `[key: string]: unknown`.

import {
  FALLBACK_REPLY,
  LLM_TIMEOUT_MS,
  MAX_TOOL_ROUNDS,
  SYSTEM_PROMPT,
} from "./prompts.ts";
import { VOICE_TOOL_DEFINITIONS, executeVoiceTool, type VoiceToolDefinition } from "./tools.ts";
import type { ToolRuntime } from "../tools/types.ts";

/** Loose chat message shape accepted by the OpenAI-compatible endpoint. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface LlmCallResult {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
}

export type LlmCall = (
  messages: ChatMessage[],
  tools: VoiceToolDefinition[],
) => Promise<LlmCallResult>;

export interface ConversationTurnResult {
  reply: string;
  /** Number of LLM round-trips used (1 = no tools, up to MAX_TOOL_ROUNDS + 1). */
  roundsUsed: number;
  toolCallsMade: string[];
}

/** Extract a text reply from the loose completion response. */
export function extractReply(response: unknown): string {
  if (!response || typeof response !== "object") return "";
  const choices = (response as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const message = (choices[0] as { message?: unknown })?.message;
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content.trim();
  return "";
}

/** Extract tool calls from the loose completion response. */
export function extractToolCalls(response: unknown): Array<{ id: string; name: string; arguments: string }> {
  if (!response || typeof response !== "object") return [];
  const choices = (response as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return [];
  const message = (choices[0] as { message?: unknown })?.message;
  if (!message || typeof message !== "object") return [];
  const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(toolCalls)) return [];
  const out: Array<{ id: string; name: string; arguments: string }> = [];
  for (const call of toolCalls) {
    if (!call || typeof call !== "object") continue;
    const c = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const name = typeof c.function?.name === "string" ? c.function.name : undefined;
    if (!name) continue;
    out.push({
      id: typeof c.id === "string" ? c.id : `call_${out.length}`,
      name,
      arguments: typeof c.function?.arguments === "string" ? c.function.arguments : "{}",
    });
  }
  return out;
}

// GLM sometimes emits tool calls as plain text instead of structured
// `tool_calls` (in its native token form or the JSON-braces form), and the
// platform does not always convert them. Parse them into real tool calls and
// strip them from visible content so they are never spoken. Token sequences
// are assembled from char codes so this source file never contains the raw
// sequences.
const tok = (name: string) => String.fromCharCode(0x3c) + name + String.fromCharCode(0x3e);
const TOOL_OPEN = tok("tool_call"); // tool-call open marker
const ARG_KEY = tok("arg_key"); // arg key open marker
const ARG_KEY_END = tok("/arg_key"); // arg key close marker
const ARG_VALUE = tok("arg_value"); // arg value open marker
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ESCAPED_OPEN = esc(TOOL_OPEN);

// JSON form: OPEN, tool name, JSON object args, optional close marker.
const TOOL_CALL_RE = new RegExp(
  ESCAPED_OPEN + "\\s*([a-zA-Z_][a-zA-Z0-9_]*)\\s*(\\{[\\s\\S]*?\\})\\s*(?:" + ESCAPED_OPEN + ")?",
  "g",
);
// Native form: OPEN, tool name, then ARG_KEY key ARG_KEY_END ARG_VALUE value chunks.
const GLM_CALL_RE = new RegExp(
  ESCAPED_OPEN + "\\s*([a-zA-Z0-9_]+)\\s*((?:" +
    ARG_KEY + "\\s*[a-zA-Z0-9_]+\\s*" + esc(ARG_KEY_END) + "\\s*" + ARG_VALUE + "\\s*[^<]*)*)",
  "g",
);
const GLM_ARG_RE = new RegExp(
  ARG_KEY + "\\s*([a-zA-Z0-9_]+)\\s*" + esc(ARG_KEY_END) + "\\s*" + ARG_VALUE + "\\s*([^<]*)",
  "g",
);
// Stray GLM tokens and unmatched open-token remnants.
const STRAY_TOKEN_RE = /<(?:arg|tool)[a-z0-9_/]*>/g;
const UNBALANCED_TOOL_RE = new RegExp(ESCAPED_OPEN + "[\\s\\S]*$");

function parseGlmArgs(section: string): Record<string, string> {
  const args: Record<string, string> = {};
  for (const m of section.matchAll(GLM_ARG_RE)) {
    args[m[1]] = m[2].trim();
  }
  return args;
}

export function parseInlineToolCalls(content: string): {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
} {
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  let seq = 0;
  const cleaned = content
    .replace(TOOL_CALL_RE, (_m: string, name: string, args: string) => {
      toolCalls.push({ id: `inline_${seq++}`, name, arguments: args });
      return "";
    })
    .replace(GLM_CALL_RE, (_m: string, name: string, section: string) => {
      toolCalls.push({ id: `inline_${seq++}`, name, arguments: JSON.stringify(parseGlmArgs(section)) });
      return "";
    })
    .replace(STRAY_TOKEN_RE, "")
    .replace(UNBALANCED_TOOL_RE, "")
    .trim();
  return { content: cleaned, toolCalls };
}

/** Remove any residual tool-call syntax (including unbalanced fragments). */
export function stripToolTokens(text: string): string {
  return text
    .replace(TOOL_CALL_RE, "")
    .replace(GLM_CALL_RE, "")
    .replace(STRAY_TOKEN_RE, "")
    .replace(UNBALANCED_TOOL_RE, "")
    .trim();
}

/** Run one conversation turn: LLM → (tool calls → LLM)… → final spoken text. */
export async function runConversationTurn(
  history: ChatMessage[],
  llmCall: LlmCall,
  runtime: ToolRuntime,
): Promise<ConversationTurnResult> {
  const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, ...history];
  const toolCallsMade: string[] = [];
  let roundsUsed = 0;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    roundsUsed = round + 1;
    const tools = round < MAX_TOOL_ROUNDS ? VOICE_TOOL_DEFINITIONS : [];
    const llmResult = await llmCall(messages, tools);
    const structured = llmResult.toolCalls ?? [];
    const parsed = parseInlineToolCalls((llmResult.content || "").trim());
    let toolCalls = [...structured, ...parsed.toolCalls];
    let content = parsed.content.trim();

    // Empty, tool-less responses happen occasionally; retry once before
    // giving up on the turn.
    if (toolCalls.length === 0 && !content && round === 0 && MAX_TOOL_ROUNDS > 0) {
      const retry = await llmCall(messages, tools);
      const retryStructured = retry.toolCalls ?? [];
      const retryParsed = parseInlineToolCalls((retry.content || "").trim());
      if (retryStructured.length === 0 && retryParsed.toolCalls.length === 0 && !retryParsed.content.trim()) {
        return { reply: FALLBACK_REPLY, roundsUsed, toolCallsMade };
      }
      toolCalls = [...retryStructured, ...retryParsed.toolCalls];
      content = retryParsed.content.trim();
    }

    if (toolCalls.length === 0) {
      return { reply: stripToolTokens(content) || FALLBACK_REPLY, roundsUsed, toolCallsMade };
    }

    // Assistant turn announcing the tool calls must stay in history so the
    // follow-up `tool` messages can reference their ids.
    messages.push({
      role: "assistant",
      content: content,
      tool_calls: toolCalls.map((c) => ({
        id: c.id,
        type: "function" as const,
        function: { name: c.name, arguments: c.arguments },
      })),
    });

    for (const call of toolCalls) {
      toolCallsMade.push(call.name);
      const result = await executeVoiceTool(call.name, call.arguments, runtime);
      if (!result) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: JSON.stringify({
            error: { code: "not_found", message: `unknown tool ${call.name}` },
          }),
        });
        continue;
      }
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: result.toolName,
        content: JSON.stringify(result.body ?? { error: { code: "internal_error", message: "empty tool response" } }),
      });
    }
  }

  // Out of rounds — ask the model for a plain-language summary with tools off.
  const finalResult = await llmCall(messages, []);
  const finalParsed = parseInlineToolCalls((finalResult.content || "").trim());
  return {
    reply: stripToolTokens(finalParsed.content) || FALLBACK_REPLY,
    roundsUsed,
    toolCallsMade,
  };
}
