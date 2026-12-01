// Tool router: POST /tools/<name> dispatch with bearer-token authentication.
//
// Security model (lightweight, suitable for trusted Telnyx AI Assistant
// webhook calls): requests must carry `Authorization: Bearer <TOOLS_AUTH_SECRET>`.
// The secret is configured through an environment variable; when it is unset
// every tool request is rejected (fail closed). GET /health stays open.

import type { ToolHttpResponse, ToolName, ToolRuntime } from "./types.ts";
import { toolError, TOOL_NAMES } from "./types.ts";
import { secretsMatch } from "./runtime.ts";
import { executeFindCrewTrip } from "./find-crew-trip.ts";
import { executeGetTripStatus } from "./get-trip-status.ts";
import { executeGetPickupInstructions } from "./get-pickup-instructions.ts";
import { executeConfirmCurbside } from "./confirm-curbside.ts";

const TOOL_HANDLERS: Record<ToolName, (input: unknown, runtime: ToolRuntime) => Promise<ToolHttpResponse>> = {
  find_crew_trip: executeFindCrewTrip,
  get_trip_status: executeGetTripStatus,
  get_pickup_instructions: executeGetPickupInstructions,
  confirm_curbside: executeConfirmCurbside,
};

function toolPathToName(pathName: string): ToolName | undefined {
  const name = pathName.replace(/^\/tools\//, "").replace(/-/g, "_");
  return (TOOL_NAMES as readonly string[]).includes(name) ? (name as ToolName) : undefined;
}

function isAuthorized(req: Request, runtime: ToolRuntime): boolean {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return secretsMatch(match?.[1]?.trim(), runtime.toolsSecret);
}

/** Handle a POST /tools/<name> request (already on a /tools/ path). */
export async function handleToolRequest(req: Request, toolName: ToolName, runtime: ToolRuntime): Promise<Response> {
  if (!runtime.toolsSecret) {
    return Response.json(toolError("unauthorized", "tool access is not configured (missing secret)", 401, toolName).body, {
      status: 401,
    });
  }
  if (!isAuthorized(req, runtime)) {
    return Response.json(toolError("unauthorized", "invalid or missing tool credentials", 401, toolName).body, {
      status: 401,
    });
  }
  if (req.method !== "POST") {
    return Response.json(toolError("method_not_allowed", "tool endpoints accept POST only", 405, toolName).body, {
      status: 405,
    });
  }

  let parsed: unknown;
  try {
    const text = await req.text();
    parsed = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    return Response.json(toolError("invalid_json", "request body is not valid JSON", 400, toolName).body, {
      status: 400,
    });
  }

  try {
    const result = await TOOL_HANDLERS[toolName](parsed, runtime);
    return Response.json(result.body, { status: result.httpStatus });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "request failed";
    // Never leak credential material or raw upstream payloads.
    console.error(`[tool:${toolName}]`, message);
    return Response.json(
      toolError("internal_error", "the tool failed to process the request", 500, toolName).body,
      { status: 500 },
    );
  }
}

/** Match POST /tools/* routes; returns the tool name when matched. */
export function matchToolRoute(req: Request, url: URL): ToolName | undefined {
  if (!url.pathname.startsWith("/tools/")) return undefined;
  return toolPathToName(url.pathname);
}
