// Airport pickup-instructions service.
//
// Deterministic lookup over the customer's own Airport Crew Pickup Guide data
// (src/data/airports.ts, guide v2 — references/654global-airport-pickup-guide-v2.md).
// No data is invented: airports no longer serviced and unknown locations are
// reported explicitly, and staging-airport behavior is preserved exactly as
// the guide states it (the driver must not be called in until the crew
// confirms they are curbside).
//
// Telnyx Edge Runtime compatible: pure data + functions, no Node APIs.

import {
  ACTIVE_AIRPORTS,
  AIRPORTS_WITHOUT_INSTRUCTIONS,
  CURBSIDE_RELEASE_LIVE,
  DISCONTINUED_AIRPORTS,
  GENERIC_STAGING_ARRIVAL_SAY,
  NOT_SERVICED_SAY,
  STAGING_PROCEDURE_STEPS,
  STANDARD_AIRPORT_WAIT_MINUTES,
  STANDARD_HOTEL_WAIT_MINUTES,
  DATA_SOURCE,
  type AirportPickup,
} from "../data/airports.ts";

export interface AppliedWaitRule {
  /** Minutes after gate arrival before a crew no-show is recorded. */
  minutes: number;
  /** What the rule is based on. */
  basis: string;
  /** Present when an airline- or airport-specific exception applied. */
  exception?: {
    appliesTo: string;
    minutes: number;
  };
}

export interface AppliedStaging {
  required: boolean;
  /** Where the driver waits, verbatim from the guide. */
  area: string | null;
  /** The guide's staging note for this airport, verbatim. */
  note: string | null;
  /** The guide's staging procedure, included only for staging airports. */
  procedure: string[];
  /** True when the crew must confirm curbside before dispatch calls the driver in. */
  crewMustConfirmCurbsideBeforeCallIn: boolean;
  /**
   * What the agent may say once the crew is confirmed curbside, verbatim from
   * the guide — surfaced ONLY while CURBSIDE_RELEASE_LIVE is true. While the
   * curbside release integration (Step 5A) is not implemented, this is null
   * so the agent can never imply that dispatch was notified or a driver was
   * released.
   */
  arrivalSay: string | null;
}

export interface AppliedCallAhead {
  /** Guide-verbatim internal rule (DEN). */
  note: string;
}

export interface PickupInstructions {
  status: "active" | "discontinued" | "unknown";
  /** Explanation for discontinued/unknown results; undefined for active ones. */
  message?: string;
  airport: {
    code: string;
    name: string | null;
    address: string | null;
  } | null;
  pickupLocation: string | null;
  /** Step-by-step walking route for long routes (MEM), in order. */
  walkingRoute: string[] | null;
  /** What to say when the crew is lost partway along the walking route. */
  walkingRouteRecoverySay: string | null;
  timeZone: string | null;
  waitAfterGateArrival: AppliedWaitRule | null;
  hotelWaitMinutes: number | null;
  staging: AppliedStaging | null;
  /** Call-ahead pickup model (DEN) — no staging lot. */
  callAhead: AppliedCallAhead | null;
  airlineInstruction: {
    label: string;
    instruction: string;
  } | null;
  passengerTypeNotes: Array<{ for: string; instruction: string }>;
  notes: string[];
  /** True for not-serviced airports when a trip IS found: hand off, never turn the crew away. */
  handOffIfTripFound: boolean;
  source: string;
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * Normalize a free-text airport query or airport name into lowercase tokens:
 * punctuation and hyphens become spaces ("Raleigh-Durham" → ["raleigh",
 * "durham"]).
 */
function nameTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Generic airport words that carry no location meaning for name matching. */
const GENERIC_AIRPORT_WORDS = new Set(["international", "airport", "regional", "sunport"]);

/** Airport name reduced to its distinguishing tokens (e.g. "Raleigh-Durham"). */
function distinguishingName(name: string): string {
  return nameTokens(name)
    .filter((t) => !GENERIC_AIRPORT_WORDS.has(t))
    .join(" ");
}

/**
 * True when every query token appears in the name tokens as a contiguous,
 * whole-token run: "raleigh" ⊂ "raleigh durham" ✓; "jackson" does NOT match
 * "jacksonville" (token match, not substring).
 */
function nameMatchesQuery(name: string, queryTokens: string[]): boolean {
  if (queryTokens.length === 0) return false;
  const tokens = nameTokens(distinguishingName(name));
  for (let i = 0; i <= tokens.length - queryTokens.length; i++) {
    if (queryTokens.every((t, j) => tokens[i + j] === t)) return true;
  }
  return false;
}

/**
 * Resolve a caller's airport reference to an entry in one of the guide lists.
 * Matching is exact airport code first; then by spoken name/city, derived
 * only from the guide's own airport names ("Raleigh" → RDU via
 * "Raleigh-Durham International Airport"). Cities that never appear in the
 * airport's name (e.g. Hobby for HOU) stay unresolved rather than guessed.
 * Ambiguous names match nothing — never a guess.
 */
function resolveByName<T extends { code: string; name: string }>(list: T[], query: string): T | undefined {
  const tokens = nameTokens(query);
  const hits = list.filter((entry) => nameMatchesQuery(entry.name, tokens));
  return hits.length === 1 ? hits[0] : undefined;
}

function findAirport(code: string): AirportPickup | undefined {
  const c = normalizeCode(code);
  return ACTIVE_AIRPORTS.find((a) => a.code === c) ?? resolveByName(ACTIVE_AIRPORTS, code);
}

function findDiscontinued(code: string) {
  const c = normalizeCode(code);
  return DISCONTINUED_AIRPORTS.find((a) => a.code === c) ?? resolveByName(DISCONTINUED_AIRPORTS, code);
}

function findWithoutInstructions(code: string) {
  const c = normalizeCode(code);
  return (
    AIRPORTS_WITHOUT_INSTRUCTIONS.find((a) => a.code === c) ??
    resolveByName(AIRPORTS_WITHOUT_INSTRUCTIONS, code)
  );
}

/** Airline matching: case-insensitive token containment, both directions. */
function matchesAirline(matchKey: string, airline: string | undefined): boolean {
  if (!airline) return false;
  const a = airline.trim().toLowerCase();
  const k = matchKey.trim().toLowerCase();
  if (a === k) return true;
  // "delta air lines" contains "delta"; "aeromexico" matches "aeromexico".
  return new RegExp(`\\b${escapeRegExp(k)}\\b`, "i").test(a);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pickAirlineInstruction(
  airport: AirportPickup,
  airline: string | undefined,
): PickupInstructions["airlineInstruction"] {
  if (!airline || !airport.airlineInstructions?.length) return null;
  const fboQuery = /\bfbo\b/i.test(airline);
  const candidates = airport.airlineInstructions
    .map((ai) => ({
      ai,
      // Remember the longest matching key so more-specific entries
      // (e.g. "Delta international") beat generic ones ("Delta").
      keyLen: Math.max(
        0,
        ...ai.matchKeys.filter((k) => matchesAirline(k, airline)).map((k) => k.length),
      ),
    }))
    .filter((c) => c.keyLen > 0);
  if (candidates.length === 0) return null;
  // More-specific match keys win (e.g. "Delta international" over "Delta").
  candidates.sort((a, b) => b.keyLen - a.keyLen);
  // Prefer FBO-specific instructions when the query mentions an FBO.
  const chosen = fboQuery
    ? candidates.find((c) => /\bfbo\b/i.test(c.ai.label)) ?? candidates[0]
    : candidates[0];
  return { label: chosen.ai.label, instruction: chosen.ai.instruction };
}

function applyWaitRule(airport: AirportPickup, airline: string | undefined): AppliedWaitRule | null {
  // Airline-specific exception (e.g. CLT Etihad crews: 60 minutes) wins over
  // an airport-wide exception so airline scope stays specific.
  if (airline && airport.waitExceptions?.length) {
    const hit = airport.waitExceptions.find((e) =>
      e.matchKeys.some((k) => matchesAirline(k, airline) && !e.matchKeys.includes("all")),
    );
    if (hit) {
      return {
        minutes: hit.minutes,
        basis: `${airport.code} exception for ${hit.appliesTo}`,
        exception: { appliesTo: hit.appliesTo, minutes: hit.minutes },
      };
    }
  }
  // Airport-wide exception (e.g. DTW 45 min for all crews).
  const all = airport.waitExceptions?.find((e) => e.matchKeys.includes("all"));
  if (all) {
    return {
      minutes: all.minutes,
      basis: `${airport.code} airport-wide exception`,
      exception: { appliesTo: all.appliesTo, minutes: all.minutes },
    };
  }
  // Defensive guard: if any airport ever lacks a stated wait, never claim one.
  // (GEG's wait is now customer-confirmed at 40 — Nov 17.)
  if (airport.maxWaitAfterGateArrivalMinutes == null) {
    return null;
  }
  return {
    minutes: airport.maxWaitAfterGateArrivalMinutes,
    basis: "guide standard (40 min after gate arrival)",
  };
}

function stagingFor(airport: AirportPickup): PickupInstructions["staging"] {
  if (!airport.staging) {
    return {
      required: false,
      area: null,
      note: null,
      procedure: [],
      crewMustConfirmCurbsideBeforeCallIn: false,
      arrivalSay: null,
    };
  }
  return {
    required: true,
    area: airport.staging.area,
    note: airport.staging.note,
    procedure: [...STAGING_PROCEDURE_STEPS],
    crewMustConfirmCurbsideBeforeCallIn: true,
    // Guide-verbatim release line — withheld until Step 5A goes live so the
    // agent can never imply a notification or release actually happened.
    arrivalSay: CURBSIDE_RELEASE_LIVE
      ? (airport.staging.arrivalSay ?? GENERIC_STAGING_ARRIVAL_SAY)
      : null,
  };
}

const EMPTY_STAGING: PickupInstructions["staging"] = {
  required: false,
  area: null,
  note: null,
  procedure: [],
  crewMustConfirmCurbsideBeforeCallIn: false,
  arrivalSay: null,
};

/**
 * Deterministic pickup-instructions lookup.
 *
 * - Active airport: returns the verbatim pickup location, time zone, waiting
 *   rule (with DTW 45-min and CLT Etihad 60-min exceptions applied), staging
 *   procedure when the airport is a staging airport, call-ahead note (DEN),
 *   long walking routes (MEM) step by step, and airline-specific instructions
 *   when the airline matches.
 * - Airports no longer serviced (LBF, MGM, MHK, PDX, SMF): status
 *   "discontinued" with the guide's verbatim no-trip script; if a trip IS
 *   found, the agent hands off to a live agent instead (handOffIfTripFound).
 * - Markets without instructions yet (ATL, OKC, RAP): status "unknown" with a
 *   hand-off message — never invented directions.
 * - Unknown locations: status "unknown" with an explicit message.
 */
export function getPickupInstructions(airportCode: string, airline?: string): PickupInstructions {
  const normalized = normalizeCode(airportCode);

  const discontinued = findDiscontinued(normalized);
  if (discontinued) {
    return {
      status: "discontinued",
      message: NOT_SERVICED_SAY,
      airport: { code: discontinued.code, name: discontinued.name, address: null },
      pickupLocation: null,
      walkingRoute: null,
      walkingRouteRecoverySay: null,
      timeZone: null,
      waitAfterGateArrival: null,
      hotelWaitMinutes: null,
      staging: null,
      callAhead: null,
      airlineInstruction: null,
      passengerTypeNotes: [],
      notes: [],
      handOffIfTripFound: true,
      source: DATA_SOURCE,
    };
  }

  const withoutInstructions = findWithoutInstructions(normalized);
  if (withoutInstructions) {
    return {
      status: "unknown",
      message: `${withoutInstructions.code} (${withoutInstructions.name}) is a 654 Global market, but pickup instructions for it are not available yet. Hand off to a live agent for directions — never guess a pickup spot.`,
      airport: { code: withoutInstructions.code, name: withoutInstructions.name, address: null },
      pickupLocation: null,
      walkingRoute: null,
      walkingRouteRecoverySay: null,
      timeZone: null,
      waitAfterGateArrival: null,
      hotelWaitMinutes: null,
      staging: null,
      callAhead: null,
      airlineInstruction: null,
      passengerTypeNotes: [],
      notes: [],
      handOffIfTripFound: true,
      source: DATA_SOURCE,
    };
  }

  const airport = findAirport(normalized);
  if (!airport) {
    return {
      status: "unknown",
      message: `"${normalized}" is not in the 654 Global Airport Crew Pickup Guide. Confirm the airport code or check with dispatch.`,
      airport: null,
      pickupLocation: null,
      walkingRoute: null,
      walkingRouteRecoverySay: null,
      timeZone: null,
      waitAfterGateArrival: null,
      hotelWaitMinutes: null,
      staging: null,
      callAhead: null,
      airlineInstruction: null,
      passengerTypeNotes: [],
      notes: [],
      handOffIfTripFound: false,
      source: DATA_SOURCE,
    };
  }

  const staging = stagingFor(airport);
  const airlineInstruction = pickAirlineInstruction(airport, airline);
  const notes: string[] = [];
  if (airline && !airlineInstruction && airport.airlineInstructions?.length) {
    notes.push(
      `No airline-specific pickup instructions listed for "${airline.trim()}" at ${airport.code}; use the standard crew pickup location.`,
    );
  }
  for (const n of airport.notes ?? []) notes.push(n);

  return {
    status: "active",
    airport: {
      code: airport.code,
      name: airport.name,
      address: airport.address ?? null,
    },
    pickupLocation: airport.pickupLocation,
    walkingRoute: airport.walkingRoute ? [...airport.walkingRoute] : null,
    walkingRouteRecoverySay: airport.walkingRouteRecoverySay ?? null,
    timeZone: airport.timeZone,
    waitAfterGateArrival: applyWaitRule(airport, airline),
    hotelWaitMinutes: STANDARD_HOTEL_WAIT_MINUTES,
    staging,
    callAhead: airport.callAhead ? { note: airport.callAhead.note } : null,
    airlineInstruction,
    passengerTypeNotes: (airport.passengerTypeNotes ?? []).map((n) => ({ for: n.for, instruction: n.instruction })),
    notes,
    handOffIfTripFound: false,
    source: DATA_SOURCE,
  };
}

export { STANDARD_AIRPORT_WAIT_MINUTES, STANDARD_HOTEL_WAIT_MINUTES };
