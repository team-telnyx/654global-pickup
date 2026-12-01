// Tool secret resolution (Step 4A deployment fix).
//
// Credentials can arrive through three channels depending on project shape
// and runtime: explicit `env` bindings (umbrella projects), process.env
// (deploy-time injection), and — for telnyx.toml function projects — the
// edge-runtime SDK's `env.SECRETS.get("<binding>")` accessor, which is async.
// This resolver checks them in that order and never logs values.

import { env as edgeEnv } from "@telnyx/edge-runtime";
import type { ToolEnv } from "./runtime.ts";

const TOOL_SECRET_KEYS = [
  "TOOLS_AUTH_SECRET",
  "MOOVEX_CLIENT_ID",
  "MOOVEX_CLIENT_SECRET",
  "ICABBI_APP_KEY",
  "ICABBI_SECRET_KEY",
] as const;

interface SecretsLike {
  get(handle: string): Promise<string>;
}

/**
 * Merge available credential sources and fill any gaps from the SDK's
 * secrets accessor. Missing secrets stay unset so the tool router fails
 * closed rather than exposing unauthenticated tool endpoints.
 */
export async function resolveToolEnv(env: ToolEnv): Promise<ToolEnv> {
  const merged: ToolEnv = {
    ...(typeof process !== "undefined" && process.env ? process.env : {}),
    ...env,
  };

  const missing = TOOL_SECRET_KEYS.filter(
    (k) => merged[k] === undefined || merged[k] === null || merged[k] === "",
  );
  if (missing.length === 0) return merged;

  try {
    const secrets = (edgeEnv as { SECRETS?: SecretsLike | undefined }).SECRETS;
    if (!secrets) return merged;
    for (const key of missing) {
      try {
        const value = await secrets.get(key);
        if (value) merged[key] = value;
      } catch {
        // This secret is not configured — leave it unset; fail closed.
      }
    }
  } catch {
    // Secrets binding unavailable in this runtime — fail closed.
  }
  return merged;
}
