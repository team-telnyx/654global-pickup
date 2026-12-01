// POST /tools/dispatch-handoff — permanently inert (Phase B decision).
//
// In the Phase B architecture the private IVR gateway is engaged entirely by
// webhook routing: the assistant's native Transfer Tool delivers the caller to
// the gateway SIP URI and the DispatchHandoff actor takes over from there.
// This tool route is therefore dead by design — it never starts an actor, no
// matter what the feature flags say. It is kept (with bearer auth) so the
// live assistant's probe and any stale tool configuration get a deterministic
// 200 "disabled" answer instead of a 404/500.
//
// Bearer authentication is unchanged; the caller allowlist remains removed.

import type { Env } from "../index.ts";
import { secretsMatch } from "../tools/runtime.ts";
import { bearerOf } from "./ivr-arm.ts";

export async function handleDispatchHandoffRoute(req: Request, env: Env): Promise<Response> {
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

  // Permanently inert: the gateway is webhook-driven, not tool-driven. No
  // request shape, feature flag, or call id changes this answer.
  return Response.json({
    status: "accepted",
    automation: "disabled",
    message: "The dispatch gateway is webhook-driven; this tool is permanently inert. Proceed with the standard transfer flow.",
  });
}
