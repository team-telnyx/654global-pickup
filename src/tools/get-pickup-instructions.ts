// Tool: get_pickup_instructions — deterministic airport pickup guidance from
// the customer's Airport Crew Pickup Guide (Step 3 service). All values are
// verbatim from the guide; unknown and discontinued airports are explicit.

import {
  getPickupInstructions,
} from "../services/pickup-instructions.ts";
import {
  toolError,
  type GetPickupInstructionsInput,
  type GetPickupInstructionsResult,
  type ToolHttpResponse,
  type ToolRuntime,
} from "./types.ts";

function validate(input: unknown): { input: GetPickupInstructionsInput } | { error: string } {
  if (typeof input !== "object" || input === null) return { error: "request body must be a JSON object" };
  const raw = input as Record<string, unknown>;
  if (typeof raw.airportCode !== "string" || raw.airportCode.trim().length === 0) {
    return { error: "airportCode is required (e.g. CLT)" };
  }
  if (raw.airline !== undefined && raw.airline !== null) {
    if (typeof raw.airline !== "string" || raw.airline.trim().length === 0) {
      return { error: "airline must be a non-empty string" };
    }
  }
  return {
    input: {
      airportCode: raw.airportCode.trim(),
      airline: typeof raw.airline === "string" ? raw.airline.trim() : undefined,
    },
  };
}

export async function executeGetPickupInstructions(
  input: unknown,
  _runtime: ToolRuntime,
): Promise<ToolHttpResponse> {
  const validated = validate(input);
  if ("error" in validated) {
    return toolError("invalid_params", validated.error, 400, "get_pickup_instructions");
  }
  const req: GetPickupInstructionsInput = validated.input;

  const detail = getPickupInstructions(req.airportCode, req.airline);

  if (detail.status === "unknown") {
    return {
      httpStatus: 200,
      body: {
        tool: "get_pickup_instructions",
        status: "unknown",
        airportCode: req.airportCode.trim().toUpperCase(),
        message: detail.message,
        requiresHumanAssistance: true,
        source: detail.source,
      } satisfies Partial<GetPickupInstructionsResult>,
    };
  }

  if (detail.status === "discontinued") {
    return {
      httpStatus: 200,
      body: {
        tool: "get_pickup_instructions",
        status: "discontinued",
        airportCode: req.airportCode.trim().toUpperCase(),
        airportName: detail.airport?.name ?? null,
        message: detail.message,
        handOffIfTripFound: detail.handOffIfTripFound,
        requiresHumanAssistance: false,
        source: detail.source,
      } satisfies Partial<GetPickupInstructionsResult>,
    };
  }

  // Compose one conversational instruction from the standard location and,
  // when present, the airline-specific variation.
  const parts: string[] = [];
  if (detail.airlineInstruction) {
    parts.push(`${detail.airlineInstruction.label}: ${detail.airlineInstruction.instruction}`);
  } else if (detail.pickupLocation) {
    parts.push(detail.pickupLocation);
  }
  const pickupInstructions = parts.join(" ") || null;

  const specialNotes: string[] = [];
  for (const n of detail.notes) specialNotes.push(n);
  for (const n of detail.passengerTypeNotes) specialNotes.push(`${n.for}: ${n.instruction}`);

  const body: GetPickupInstructionsResult = {
    tool: "get_pickup_instructions",
    status: "active",
    airportCode: detail.airport?.code ?? req.airportCode.trim().toUpperCase(),
    airportName: detail.airport?.name ?? null,
    airline: req.airline ?? null,
    pickupInstructions,
    pickupLocation: detail.pickupLocation,
    walkingRouteSteps: detail.walkingRoute,
    walkingRouteRecoverySay: detail.walkingRouteRecoverySay,
    stagingRequired: detail.staging?.required ?? false,
    crewMustConfirmCurbsideBeforeCallIn: detail.staging?.crewMustConfirmCurbsideBeforeCallIn ?? false,
    stagingArea: detail.staging?.area ?? null,
    // Guide-verbatim release line, null until the curbside release integration
    // (Step 5A) is live — the agent must never imply a release happened.
    stagingArrivalSay: detail.staging?.arrivalSay ?? null,
    callAheadNote: detail.callAhead?.note ?? null,
    waitingTimeMinutes: detail.waitAfterGateArrival?.minutes ?? null,
    waitingTimeBasis: detail.waitAfterGateArrival?.basis ?? null,
    hotelWaitMinutes: detail.hotelWaitMinutes,
    timeZone: detail.timeZone,
    specialNotes,
    requiresHumanAssistance: false,
    source: detail.source,
  };
  return { httpStatus: 200, body };
}
