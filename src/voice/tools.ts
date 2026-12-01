// Voice tool layer (Step 4B): OpenAI-style function definitions for the LLM
// plus an executor that calls the Step 4A tool handlers directly.
//
// The voice agent executes the same handlers the HTTP tool endpoints use, so
// all real-data guarantees (no invented trips, no PII, explicit
// unavailable/error statuses) apply unchanged.

import type { ToolHttpResponse, ToolName, ToolRuntime } from "../tools/types.ts";
import { TOOL_NAMES } from "../tools/types.ts";
import { executeFindCrewTrip } from "../tools/find-crew-trip.ts";
import { executeGetTripStatus } from "../tools/get-trip-status.ts";
import { executeGetPickupInstructions } from "../tools/get-pickup-instructions.ts";
import { executeConfirmCurbside } from "../tools/confirm-curbside.ts";

/** OpenAI-style function tool definition (accepted by Telnyx AI createCompletion). */
export interface VoiceToolDefinition {
  type: "function";
  function: {
    name: ToolName;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
    };
  };
}

export const VOICE_TOOL_DEFINITIONS: VoiceToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "find_crew_trip",
      description:
        "Find a crew member's scheduled ride reservation by flight number in the live dispatch system. Call this when the caller gives you a flight number. Returns the reservation, scheduled pickup time, and pickup/dropoff locations; when several reservations match, returns candidates and a clarification question to ask the caller.",
      parameters: {
        type: "object",
        properties: {
          flightNumber: {
            type: "string",
            description:
              "The flight number the caller stated, e.g. 'AA639' or 'Delta 2341' (normalize to airline code + number).",
          },
          pickupDate: {
            type: "string",
            description:
              "Optional pickup date the caller mentions, in YYYY-MM-DD format. Omit unless the caller states a date.",
          },
          pickupType: {
            type: "string",
            enum: ["airport", "hotel"],
            description:
              "Optional: whether this leg is the airport pickup or the hotel run. Omit if unknown.",
          },
        },
        required: ["flightNumber"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_trip_status",
      description:
        "Get the live status of a known trip: booking status, driver assignment, vehicle, and — only when the live tracking feed supplies one — the driver's ETA in minutes. Use after find_crew_trip has given you a reservationId or tripId.",
      parameters: {
        type: "object",
        properties: {
          reservationId: {
            type: "string",
            description: "Reservation ID from find_crew_trip. Use this or tripId.",
          },
          tripId: {
            type: "string",
            description: "Trip ID from find_crew_trip. Use this or reservationId.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_pickup_instructions",
      description:
        "Get the airport pickup instructions for crews (where to meet the driver). Requires the airport code, e.g. 'CLT', 'ORD', 'DFW'.",
      parameters: {
        type: "object",
        properties: {
          airportCode: {
            type: "string",
            description: "Three-letter IATA airport code, e.g. 'CLT'.",
          },
          airline: {
            type: "string",
            description: "Optional airline name if the caller mentions one.",
          },
        },
        required: ["airportCode"],
      },
    },
  },
];

const TOOL_HANDLERS: Record<ToolName, (input: unknown, runtime: ToolRuntime) => Promise<ToolHttpResponse>> = {
  find_crew_trip: executeFindCrewTrip,
  get_trip_status: executeGetTripStatus,
  get_pickup_instructions: executeGetPickupInstructions,
  confirm_curbside: executeConfirmCurbside,
};

/** A tool result shaped for the conversation history. */
export interface VoiceToolResult {
  toolCallId: string;
  toolName: ToolName;
  /** true when the tool returned a structured business error (HTTP != 200). */
  isError: boolean;
  body: unknown;
}

/**
 * Execute one voice tool by name against the shared tool runtime.
 * Never throws — transport-level errors are returned as structured bodies
 * so the model can explain the failure to the caller.
 */
export async function executeVoiceTool(
  toolName: string,
  args: unknown,
  runtime: ToolRuntime,
): Promise<VoiceToolResult | undefined> {
  if (!(TOOL_NAMES as readonly string[]).includes(toolName)) return undefined;
  const handler = TOOL_HANDLERS[toolName as ToolName];
  let input: unknown = args;
  if (typeof args === "string") {
    try {
      input = JSON.parse(args) as unknown;
    } catch {
      return {
        toolCallId: "",
        toolName: toolName as ToolName,
        isError: true,
        body: { error: { code: "invalid_params", message: "arguments were not valid JSON" } },
      };
    }
  }
  try {
    const response = await handler(input, runtime);
    return {
      toolCallId: "",
      toolName: toolName as ToolName,
      isError: response.httpStatus !== 200,
      body: response.body,
    };
  } catch (e: unknown) {
    return {
      toolCallId: "",
      toolName: toolName as ToolName,
      isError: true,
      body: {
        error: {
          code: "upstream_error",
          message: e instanceof Error ? e.message : "tool execution failed",
        },
      },
    };
  }
}
