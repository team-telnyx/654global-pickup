// Tool runtime factory — builds authenticated API clients from environment
// values. Edge Runtime compatible: plain objects and fetch only.
//
// Security: TOOLS_AUTH_SECRET guards the tool endpoints. When it is unset the
// tool router fails closed (all tool requests rejected) so a misconfigured
// deployment can never expose the business tools publicly.

import { MoovexClient } from "../integrations/moovex.ts";
import { IcabbiClient } from "../integrations/icabbi.ts";
import { MakeCurbsideClient } from "../integrations/make-curbside.ts";
import { TripStatusService } from "../services/trip-status.ts";
import type { ToolRuntime } from "./types.ts";

export type ToolEnv = Record<string, unknown>;

function str(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value);
  return s.length > 0 ? s : undefined;
}

/**
 * Build the tool runtime from environment bindings (Edge `env` object or
 * `process.env` locally). Credentials are never logged.
 */
export function createToolRuntime(env: ToolEnv): ToolRuntime {
  const moovexBaseUrl = str(env.MOOVEX_BASE_URL) ?? "https://api.moovex.ai";
  const icabbiBaseUrl = str(env.ICABBI_BASE_URL) ?? "https://api.icabbi.us/us3";
  const moovex = new MoovexClient({
    baseUrl: moovexBaseUrl,
    clientId: str(env.MOOVEX_CLIENT_ID) ?? "",
    clientSecret: str(env.MOOVEX_CLIENT_SECRET) ?? "",
  });
  const icabbi = new IcabbiClient({
    baseUrl: icabbiBaseUrl,
    appKey: str(env.ICABBI_APP_KEY) ?? "",
    secretKey: str(env.ICABBI_SECRET_KEY) ?? "",
  });
  // Step 5A: the dedicated Make.com curbside webhook. When the URL or the key
  // is missing, makeCurbside stays unset and confirm_curbside reports
  // config_error without calling out.
  const makeCurbsideUrl = str(env.MAKE_CURBSIDE_WEBHOOK_URL);
  const makeCurbsideKey = str(env.MAKE_CURBSIDE_KEY);
  const makeCurbside =
    makeCurbsideUrl && makeCurbsideKey
      ? new MakeCurbsideClient({ url: makeCurbsideUrl })
      : undefined;
  // TEST MODE is a deliberate operator action, set as an Edge secret:
  // MAKE_CURBSIDE_TEST_MODE=1. It only ever points at the dedicated TEST
  // scenario (read-only + simulated Slack) and never releases real drivers.
  const makeCurbsideTestMode = ["1", "true"].includes(str(env.MAKE_CURBSIDE_TEST_MODE) ?? "");
  return {
    moovex,
    icabbi,
    tripStatus: new TripStatusService(moovex, icabbi),
    toolsSecret: str(env.TOOLS_AUTH_SECRET),
    makeCurbside,
    makeCurbsideKey,
    makeCurbsideTestMode,
  };
}

/**
 * Constant-shape secret comparison (not a guaranteed constant-time primitive,
 * but it never leaks length-dependent branches in the common path).
 */
export function secretsMatch(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}
