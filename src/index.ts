// 654global-pickup — Telnyx Edge Compute function.
//
// Step 1: /health (open) and root startup probe (open).
// Step 2A/2B: Moovex + iCabbi integrations (src/integrations, src/services).
// Step 3: airport pickup-instructions service (src/services, src/data).
// Step 4A: AI-agent tool endpoints under POST /tools/* (bearer-token protected;
// fail closed when TOOLS_AUTH_SECRET is not configured).
// Step 4B: AI voice agent — Call Control webhook /webhooks/voice, debug
// endpoints, and bearer-protected Telnyx status/provision/dial routes.

export { CrewPickupAgent } from "./voice/agent.ts";
export { IvrDtmfScheduler } from "./voice/ivr-scheduler.ts";
export { DispatchHandoff } from "./voice/dispatch-handoff.ts";
import { createToolRuntime, type ToolEnv } from "./tools/runtime.ts";
import { resolveToolEnv } from "./tools/secrets.ts";
import { handleToolRequest, matchToolRoute } from "./tools/router.ts";
import { toolError } from "./tools/types.ts";
import {
  handleTelnyxStatus,
  handleVoiceDebugCall,
  handleVoiceDebugCalls,
  handleVoiceProbe,
  handleVoiceDebugTurn,
  handleVoiceDial,
  handleVoiceProvision,
  handleVoiceWebhook,
} from "./voice/routes.ts";
import { handleIvrArmRoute, handleIvrProbeRoute } from "./voice/ivr-arm.ts";
import { handleDispatchHandoffRoute } from "./voice/dispatch-handoff-route.ts";

export interface Env {
  // Secrets bound via [[secrets]] in telnyx.toml appear here once declared.
  // Tool endpoints require TOOLS_AUTH_SECRET plus the Moovex/iCabbi creds.
  [key: string]: unknown;
}

export const SERVICE_NAME = "654global-pickup";

/**
 * GET /health — liveness probe. Unauthenticated.
 * Returns {"status":"ok","service":"654global-pickup"}.
 */
export async function handleHealth(_req: Request): Promise<Response> {
  return Response.json({ status: "ok", service: SERVICE_NAME });
}

type RouteHandler = (req: Request, env: Env) => Promise<Response>;

/** Route table: method+path → handler. /tools/* is handled separately. */
const ROUTES: Array<{ method: string; path: string; handler: (req: Request) => Promise<Response> }> = [
  { method: "GET", path: "/health", handler: handleHealth },
];

/**
 * Voice routes: handled against the ambient env (bindings live on env, not
 * just closure state). Routes stay disabled (404) until the VOICE_AGENT
 * actor binding is declared in telnyx.toml and deployed — dormant Step 4B.
 */
function voiceConfigured(env: Env): boolean {
  const ns = (env as Record<string, unknown>).VOICE_AGENT;
  return Boolean(ns && typeof (ns as { idFromName?: unknown }).idFromName === "function");
}

function matchVoiceRoute(req: Request, url: URL, env: Env): RouteHandler | undefined {
  if (!voiceConfigured(env)) return undefined;
  if (req.method === "POST" && url.pathname === "/webhooks/voice") return handleVoiceWebhookRoute;
  if (req.method === "GET" && url.pathname === "/debug/voice/call") return handleVoiceDebugCallRoute;
  if (req.method === "GET" && url.pathname === "/debug/voice/calls") return handleVoiceDebugCallsRoute;
  if (req.method === "POST" && url.pathname === "/debug/voice/probe") return handleVoiceProbeRoute;
  if (req.method === "POST" && url.pathname === "/debug/voice/turn") return handleVoiceDebugTurnRoute;
  if (req.method === "GET" && url.pathname === "/debug/telnyx-status") return handleTelnyxStatusRoute;
  if (req.method === "POST" && url.pathname === "/admin/voice/provision") return handleVoiceProvisionRoute;
  if (req.method === "POST" && url.pathname === "/admin/voice/dial") return handleVoiceDialRoute;
  return undefined;
}

function handleVoiceWebhookRoute(req: Request, env: Env): Promise<Response> {
  return handleVoiceWebhook(req, env);
}
function handleVoiceDebugCallRoute(req: Request, env: Env): Promise<Response> {
  return handleVoiceDebugCall(req, env);
}
function handleVoiceDebugCallsRoute(req: Request, env: Env): Promise<Response> {
  return handleVoiceDebugCalls(req, env);
}
function handleVoiceProbeRoute(req: Request, env: Env): Promise<Response> {
  return handleVoiceProbe(req, env);
}
function handleVoiceDebugTurnRoute(req: Request, env: Env): Promise<Response> {
  return handleVoiceDebugTurn(req, env);
}
function handleTelnyxStatusRoute(req: Request, env: Env): Promise<Response> {
  return handleTelnyxStatus(req, env);
}
function handleVoiceProvisionRoute(req: Request, env: Env): Promise<Response> {
  return handleVoiceProvision(req, env);
}
function handleVoiceDialRoute(req: Request, env: Env): Promise<Response> {
  return handleVoiceDial(req, env);
}

function matchRoute(req: Request, url: URL): RouteHandler | undefined {
  for (const route of ROUTES) {
    if (req.method === route.method && url.pathname === route.path) {
      return route.handler;
    }
  }
  return undefined;
}

/**
 * IVR-arm route: always matched so an unbound deployment surfaces a clear 503
 * from the handler (bearer auth still applies first).
 */
function matchIvrArmRoute(req: Request, url: URL): RouteHandler | undefined {
  if (req.method === "POST" && url.pathname === "/tools/ivr-arm") return handleIvrArmRoute;
  if (req.method === "GET" && url.pathname === "/debug/ivr/probe") return handleIvrProbeRoute;
  if (req.method === "POST" && url.pathname === "/tools/dispatch-handoff") return handleDispatchHandoffRoute;
  return undefined;
}

/** Shared router: takes an env (Edge bindings or process.env) plus request. */
export async function routeRequest(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);

  // Startup/liveness probe target: the function root must return 200.
  if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
    return Response.json({
      status: "ok",
      service: SERVICE_NAME,
      routes: Object.fromEntries(ROUTES.map((r) => [`${r.method} ${r.path}`, "ok"])),
    });
  }

  const handler = matchRoute(req, url) ?? matchVoiceRoute(req, url, env) ?? matchIvrArmRoute(req, url);
  if (handler) {
    try {
      return await handler(req, env);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "request failed";
      console.error("[router]", url.pathname, msg);
      return Response.json({ error: "internal error" }, { status: 500 });
    }
  }

  // Tool endpoints (bearer-token protected; fail closed without a secret).
  const toolName = matchToolRoute(req, url);
  if (toolName) {
    const merged = await resolveToolEnv(env as ToolEnv);
    const runtime = createToolRuntime(merged);
    return handleToolRequest(req, toolName, runtime);
  }
  if (url.pathname.startsWith("/tools/") && req.method === "POST") {
    return Response.json(toolError("not_found", `unknown tool path ${url.pathname}`, 404).body, { status: 404 });
  }

  return Response.json(
    {
      service: SERVICE_NAME,
      routes: Object.fromEntries(ROUTES.map((r) => [`${r.method} ${r.path}`, "ok"])),
    },
    { status: 404 },
  );
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return routeRequest(req, env ?? {});
  },
};
