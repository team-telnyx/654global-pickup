// POST /tools/ivr-arm — arms the automatic IVR Option-2 selection for the
// current call (Step 5B, Option C). The AI Assistant calls it immediately
// before the native transfer tool when a live-dispatch hand-off applies.
//
// The caller's call_control_id arrives as a preset webhook field templated by
// Telnyx from the system dynamic variable {{call_control_id}} — the LLM never
// sees or chooses it. The route validates the shape, hands the value to the
// durable IvrDtmfScheduler actor, and returns immediately; the actual DTMF is
// fired later from the actor's alarm, detached from this request.

import type { Env } from "../index.ts";
import { secretsMatch, type ToolEnv } from "../tools/runtime.ts";
import type { IvrDtmfScheduler } from "./ivr-scheduler.ts";

/** E.164-style call control id as Telnyx issues for AI-assistant calls. */
export const CALL_CONTROL_RE = /^v3:[A-Za-z0-9_-]{10,120}$/;

/** Actor-namespace surface needed to arm the scheduler (mirrors stub rules). */
export interface SchedulerNamespaceLike {
  idFromName(name: string): {
    arm(callerCallControlId: string): Promise<void>;
    probe?(): Promise<{ apiKeyConfigured: boolean; source: string }>;
  };
}

function bearerOf(req: Request): string {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  return match?.[1]?.trim() ?? "";
}
export { bearerOf };

/** Ensure the caller leg id is echoed without leaking other identifiers. */
function echoId(id: string): string {
  return `${id.slice(0, 8)}…`;
}
export { echoId };

export async function handleIvrArmRoute(req: Request, env: Env): Promise<Response> {
  // Bearer auth with the same shared secret as every other tool endpoint.
  const merged: Record<string, unknown> = {
    ...(typeof process !== "undefined" ? process.env : {}),
    ...env,
  };
  const expected = (merged.TOOLS_AUTH_SECRET as string | undefined) ?? "";
  if (!expected || !secretsMatch(bearerOf(req), expected)) {
    return Response.json(
      { error: { code: "unauthorized", message: "missing or invalid bearer token" } },
      { status: 401 },
    );
  }

  // ── Safety gate (Phase A) ─────────────────────────────────────────────────
  // Automatic DTMF stays OFF unless IVR_ARM_ENABLED is exactly "true". When
  // disabled the route answers exactly as the assistant expects (200, armed)
  // but never arms the actor — behavior-neutral for the live flow, which then
  // relies on the caller pressing 2 manually, exactly as before the fix.
  if (merged.IVR_ARM_ENABLED !== "true") {
    return Response.json({
      status: "armed",
      automation: "disabled",
      message:
        "Automation is disabled; the caller will select IVR Option 2 manually after the transfer.",
    });
  }

  // ── Safety gate (Phase B conflict guard) ──────────────────────────────────
  // While the Phase B SIP-gateway hand-off is enabled, the assistant's
  // transfer goes to the gateway, which navigates the dispatch IVR itself
  // (dial RC, send DTMF, bridge). Arming the Option C DTMF scheduler on top
  // of that would risk a second "2" on the dispatch path. Refuse to arm —
  // answering exactly as the assistant expects — while the gateway flag is
  // on. The refusal disappears automatically when the flag is turned back
  // off, so rollback needs no code change beyond the flag.
  if (merged.DISPATCH_GATEWAY_ENABLED === "true") {
    return Response.json({
      status: "armed",
      automation: "disabled",
      message:
        "Gateway hand-off is active; the dispatch IVR is navigated by the gateway and automatic Option 2 selection is not armed.",
    });
  }

  const schedulerNs = (env as { IVR_SCHEDULER?: unknown }).IVR_SCHEDULER as
    | SchedulerNamespaceLike
    | undefined;
  if (!schedulerNs || typeof schedulerNs.idFromName !== "function") {
    return Response.json(
      { error: { code: "not_configured", message: "scheduler actor is not bound" } },
      { status: 503 },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse((await req.text()) || "{}");
  } catch {
    return Response.json(
      { error: { code: "invalid_json", message: "request body is not valid JSON" } },
      { status: 400 },
    );
  }

  const callControlId = (body as { callControlId?: unknown })?.callControlId;
  if (typeof callControlId !== "string" || !CALL_CONTROL_RE.test(callControlId)) {
    return Response.json(
      { error: { code: "invalid_params", message: "callControlId is required (v3:… call control id)" } },
      { status: 400 },
    );
  }

  // One actor per armed call — the id is the caller leg id.
  const scheduler = schedulerNs.idFromName(`ivr-${callControlId}`);
  await scheduler.arm(callControlId);

  return Response.json({
    status: "armed",
    automation: "enabled",
    callControlId: echoId(callControlId),
    message:
      "The dispatch IVR Option 2 will be selected automatically after the transfer connects.",
  });
}

/**
 * GET /debug/ivr/probe — verifies that the scheduler actor can resolve the
 * Call Control REST key in the deployed runtime (the Phase A fix target).
 * Bearer-protected like every tool route; reports only whether a key resolved
 * and from which source — never the value itself.
 */
export async function handleIvrProbeRoute(req: Request, env: Env): Promise<Response> {
  const merged: Record<string, unknown> = {
    ...(typeof process !== "undefined" ? process.env : {}),
    ...env,
  };
  const expected = (merged.TOOLS_AUTH_SECRET as string | undefined) ?? "";
  if (!expected || !secretsMatch(bearerOf(req), expected)) {
    return Response.json(
      { error: { code: "unauthorized", message: "missing or invalid bearer token" } },
      { status: 401 },
    );
  }

  const schedulerNs = (env as { IVR_SCHEDULER?: unknown }).IVR_SCHEDULER as
    | (SchedulerNamespaceLike & {
        idFromName(name: string): { probe(): Promise<{ apiKeyConfigured: boolean; source: string }> };
      })
    | undefined;
  if (!schedulerNs || typeof schedulerNs.idFromName !== "function") {
    return Response.json(
      { error: { code: "not_configured", message: "scheduler actor is not bound" } },
      { status: 503 },
    );
  }

  // A dedicated long-lived probe instance — separate from any armed call.
  const stub = schedulerNs.idFromName("ivr-probe");
  if (typeof stub.probe !== "function") {
    return Response.json(
      { error: { code: "not_configured", message: "scheduler actor has no probe method" } },
      { status: 503 },
    );
  }
  const probe = await stub.probe();
  return Response.json({ status: "ok", ...probe });
}
