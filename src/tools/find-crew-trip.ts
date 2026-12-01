// Tool: find_crew_trip — locate a crew member's reservation/trip by flight
// number using real Moovex data (verified server-side flightNumber filter).
//
// Never auto-selects an ambiguous trip: multiple candidates are returned for
// clarification, and upstream errors surface as status "error" — never fake
// success. Only fields present in actual API responses are returned.

import type { MoovexClient } from "../integrations/moovex.ts";
import { unixToLocalIso } from "../integrations/moovex.ts";
import { AIRLINE_CODE_ALIASES } from "../data/airports.ts";
import { categorizeTripStatus } from "../services/trip-status.ts";
import {
  toolError,
  type FindCrewTripInput,
  type FindCrewTripResult,
  type ToolHttpResponse,
  type ToolRuntime,
} from "./types.ts";

const MAX_RESULTS = 200; // hard cap across pages
const PAGE_SIZE = 50;

/**
 * Airline-code aliases from the guide (§1): Hawaiian (HA) flights track under
 * AS, TE can mean American (AA), and 9E can mean Delta (DL). Used only when
 * the spoken code finds nothing — the alias result is real data the agent
 * confirms with the caller.
 */
function aliasCandidates(flightNumber: string): Array<{ code: string; alias: string }> {
  const match = /^([A-Z0-9]+?)(\d+)$/.exec(flightNumber);
  if (!match) return [];
  const [, code, digits] = match;
  const alias = AIRLINE_CODE_ALIASES[code];
  return alias ? [{ code, alias: `${alias}${digits}` }] : [];
}

/**
 * Leading-zero variants of the flight-number digits (guide: a caller says
 * "A A five twenty-five" → AA525, while Moovex stores AA0525). Only real
 * stored forms are ever returned; variants are tried solely after the exact
 * form (and its airline aliases) find nothing.
 */
function zeroPadVariants(flightNumber: string): string[] {
  const match = /^([A-Z0-9]+?)(\d+)$/.exec(flightNumber);
  if (!match) return [];
  const [, code, digits] = match;
  const variants = new Set<string>();
  // Standard IATA flight numbers are at most 4 digits.
  if (digits.length < 4) variants.add(`${code}${digits.padStart(4, "0")}`);
  if (digits.startsWith("0") && digits.replace(/^0+/, "").length > 0) {
    variants.add(`${code}${digits.replace(/^0+/, "")}`);
  }
  variants.delete(flightNumber);
  return [...variants];
}

/** Parse a YYYY-MM-DD string into a UTC midnight timestamp, or null if invalid. */
function parseDateOnly(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const ts = Date.parse(`${value.trim()}T00:00:00Z`);
  return Number.isNaN(ts) ? null : ts;
}

function utcDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function normalizeFlightNumber(value: unknown): string {
  return String(value ?? "").trim().toUpperCase().replace(/\s+/g, "");
}

/** Validate and normalize tool input; returns an error message on failure. */
function validate(input: unknown): { input: FindCrewTripInput } | { error: string } {
  if (typeof input !== "object" || input === null) return { error: "request body must be a JSON object" };
  const raw = input as Record<string, unknown>;
  const flightNumber = normalizeFlightNumber(raw.flightNumber);
  if (!/^[A-Z0-9]{2,8}$/.test(flightNumber)) {
    return { error: "flightNumber is required (2-8 letters/digits, e.g. AA1727)" };
  }
  // A flight number without an airline designator (e.g. bare "2551") cannot be
  // trusted: the caller never said it in that form, and a search on it would
  // return reservations belonging to whoever else is flying that number. An
  // assistant must ask for the airline instead of searching a bare number.
  if (!/[A-Z]/.test(flightNumber)) {
    return { error: "flightNumber must include the airline code (e.g. AA1727). Ask the caller which airline their flight is with." };
  }
  if (!/\d/.test(flightNumber)) {
    return { error: "flightNumber must include the flight number digits (e.g. AA1727)" };
  }
  if (raw.pickupDate !== undefined && raw.pickupDate !== null) {
    if (typeof raw.pickupDate !== "string" || parseDateOnly(raw.pickupDate) === null) {
      return { error: "pickupDate must be a YYYY-MM-DD date" };
    }
  }
  if (raw.location !== undefined && raw.location !== null) {
    if (typeof raw.location !== "string" || raw.location.trim().length === 0) {
      return { error: "location must be a non-empty string" };
    }
  }
  if (raw.pickupType !== undefined && raw.pickupType !== null) {
    if (raw.pickupType !== "airport" && raw.pickupType !== "hotel") {
      return { error: 'pickupType must be "airport" or "hotel"' };
    }
  }
  return {
    input: {
      flightNumber,
      pickupDate: typeof raw.pickupDate === "string" ? raw.pickupDate.trim() : undefined,
      location: typeof raw.location === "string" ? raw.location.trim() : undefined,
      pickupType: raw.pickupType === "airport" || raw.pickupType === "hotel" ? raw.pickupType : undefined,
    },
  };
}

/**
 * Build a spoken clarification question from verified candidate details.
 * Options never include terminated trips (canceled or already completed —
 * a pickup option must be one the caller can still take). Locations that
 * differ only in casing are treated as the same place. Candidates are
 * distinguished by whatever actually differs (pickup location, local pickup
 * date+time, or destination); when nothing differs, the caller is asked for a
 * different identifying detail — never given two identical descriptions.
 */
function buildClarificationQuestion(flightNumber: string, candidates: FindCrewTripResult["candidates"]): string {
  const options = actionable(candidates);
  if (options.length === 0) {
    const statuses = [...new Set(candidates.map((c) => (c.reservationStatus ?? "").toLowerCase()))];
    const label = statuses.length === 1 && statuses[0] === "canceled" ? "canceled" : "canceled or already completed";
    return `I found ${candidates.length} trip${candidates.length === 1 ? "" : "s"} for flight ${flightNumber}, but ${candidates.length === 1 ? "it shows" : "they all show"} as ${label}. Would you like me to check with dispatch?`;
  }
  const locations = uniqueCaseInsensitive(options.map((c) => c.pickupLocation).filter(Boolean) as string[]);
  const times = [...new Set(options.map((c) => c.scheduledPickupTimeLocal ?? c.scheduledPickupTime).filter(Boolean))] as string[];
  const dropoffs = uniqueCaseInsensitive(options.map((c) => c.dropoffLocation).filter(Boolean) as string[]);
  // Local times are spoken as M/D HH:mm (from the offset-aware local ISO) —
  // never "UTC". The date is included because two trips can share a clock time
  // on different days (e.g. 04:10 Nov 13 vs 04:10 Nov 14).
  const spoken = (t: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(t);
    return m ? `${Number(m[2])}/${Number(m[3])} ${m[4]}` : t;
  };
  if (locations.length > 1) {
    return `I found ${options.length} trips for flight ${flightNumber} — pickups at ${locations.slice(0, 3).join(" and ")}. Which location is your pickup?`;
  }
  if (times.length > 1) {
    const at = locations.length === 1 ? ` at ${locations[0]}` : "";
    return `I found ${options.length} trips for flight ${flightNumber}${at}, with pickup times ${times
      .slice(0, 3)
      .map(spoken)
      .join(" and ")}. Which pickup time is yours?`;
  }
  if (dropoffs.length > 1) {
    return `I found ${options.length} trips for flight ${flightNumber}, all picking up at ${locations[0] ?? "the same place"}, going to ${dropoffs.slice(0, 3).join(" and ")}. Which one is yours?`;
  }
  return `I found ${options.length} trips for flight ${flightNumber} with the same pickup details. Could you tell me one thing that sets your trip apart — like the pickup time or where you're headed?`;
}

/** Trips the caller can still take: not canceled, not already completed. */
function actionable(candidates: FindCrewTripResult["candidates"]): FindCrewTripResult["candidates"] {
  return candidates.filter((c) => {
    const status = (c.reservationStatus ?? "").toLowerCase();
    return status !== "canceled" && status !== "dropped";
  });
}

/** Set-dedupe that ignores letter case, keeping the first-seen display form. */
function uniqueCaseInsensitive(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const key = v.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v);
    }
  }
  return out;
}

/**
 * Search Moovex reservations for a flight. Uses the server-side flightNumber
 * filter, paginates only as needed (up to MAX_RESULTS), and narrows by the
 * date window and, optionally, the requested pickup location.
 */
export async function executeFindCrewTrip(input: unknown, runtime: ToolRuntime): Promise<ToolHttpResponse> {
  const validated = validate(input);
  if ("error" in validated) {
    return toolError("invalid_params", validated.error, 400, "find_crew_trip");
  }
  const req: FindCrewTripInput = validated.input;

  // Resolve the date window: explicit pickupDate → that day only;
  // otherwise today (UTC) ± 1 day.
  let windowDays: number;
  let dateAnchor: string;
  if (req.pickupDate) {
    windowDays = 0;
    dateAnchor = req.pickupDate;
  } else {
    windowDays = 1;
    dateAnchor = utcDateOnly(new Date());
  }
  const dayStart = parseDateOnly(dateAnchor) as number;
  const padMs = windowDays * 86_400_000;
  const fromDateSec = Math.floor((dayStart - padMs) / 1000);
  const toDateSec = Math.floor((dayStart + 86_400_000 + padMs - 1) / 1000);
  const dateWindow = { from: new Date(fromDateSec * 1000).toISOString(), to: new Date(toDateSec * 1000).toISOString() };

  const retrievedAt = new Date().toISOString();
  // Set only when the spoken flight number matched under a different stored
  // form (airline alias or leading-zero variant); null means exact match.
  let flightNumberMatched: string | null = null;
  const base: Omit<FindCrewTripResult, "status" | "reservationId" | "tripId" | "pickupLocation" | "dropoffLocation" | "scheduledPickupTime" | "requiresClarification" | "clarificationQuestion" | "candidates"> = {
    tool: "find_crew_trip",
    flightNumber: req.flightNumber,
    dateWindow,
    retrievedAt,
    source: "moovex",
    scheduledPickupTimeLocal: null,
    pickupTimezone: null,
    reservationStatus: null,
    statusCategory: "unknown",
    airlineAlias: null,
    flightNumberMatched,
  };

  // Paginate the server-filtered list as needed, for one flight-number form.
  async function searchFlightNumber(
    flightNo: string,
  ): Promise<Array<Awaited<ReturnType<MoovexClient["listReservations"]>>["records"][number]>> {
    const found: Awaited<ReturnType<MoovexClient["listReservations"]>>["records"] = [];
    let totalResults = 0;
    let totalPages = 1;
    for (let page = 1; page <= 10 && found.length < Math.min(totalResults || PAGE_SIZE, MAX_RESULTS); page++) {
      const pageData = await runtime.moovex.listReservations({
        fromDate: String(fromDateSec),
        toDate: String(toDateSec),
        limit: PAGE_SIZE,
        page,
        flightNumber: flightNo,
      });
      totalResults = pageData.totalResults;
      totalPages = pageData.totalPages;
      found.push(...pageData.records);
      if (page >= totalPages) break;
    }
    return found;
  }

  let records: Awaited<ReturnType<MoovexClient["listReservations"]>>["records"];
  try {
    records = await searchFlightNumber(req.flightNumber);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      httpStatus: 502,
      body: { tool: "find_crew_trip", status: "error", error: { code: "upstream_error", message: `Moovex search failed: ${message}` }, retrievedAt, source: "moovex" },
    };
  }

  // Airline-code aliases (guide): try only when the spoken code found nothing.
  let airlineAlias: FindCrewTripResult["airlineAlias"] = null;
  if (records.length === 0) {
    for (const alt of aliasCandidates(req.flightNumber)) {
      try {
        const aliasRecords = await searchFlightNumber(alt.alias);
        if (aliasRecords.length > 0) {
          records = aliasRecords;
          airlineAlias = { requested: req.flightNumber, used: alt.alias };
          flightNumberMatched = alt.alias;
          break;
        }
      } catch {
        // Alias lookup failure must not mask the primary (empty) result.
      }
    }
  }

  // Leading-zero variants (guide): a caller who says "A A five twenty-five"
  // means AA525 while Moovex stores AA0525. Tried only after the exact form
  // and aliases found nothing, and only over real Moovex results — a match is
  // never invented, and an ambiguous variant still requires clarification.
  if (records.length === 0) {
    const variants: Array<{ variant: string; ofAlias: string | null }> = [];
    for (const variant of zeroPadVariants(req.flightNumber)) {
      variants.push({ variant, ofAlias: null });
    }
    for (const alt of aliasCandidates(req.flightNumber)) {
      for (const variant of zeroPadVariants(alt.alias)) {
        variants.push({ variant, ofAlias: alt.alias });
      }
    }
    for (const { variant, ofAlias } of variants) {
      try {
        const variantRecords = await searchFlightNumber(variant);
        if (variantRecords.length > 0) {
          records = variantRecords;
          airlineAlias = ofAlias ? { requested: req.flightNumber, used: ofAlias } : null;
          flightNumberMatched = variant;
          break;
        }
      } catch {
        // Variant lookup failure must not mask the primary (empty) result.
      }
    }
  }

  // Surface the stored form actually matched (exact form leaves it null).
  base.flightNumberMatched = flightNumberMatched;

  // Normalize + filter (server already matched flightNumber; keep an exact
  // case-insensitive check and the optional location narrowing).
  const searchNumber = flightNumberMatched ?? airlineAlias?.used ?? req.flightNumber;
  let matched = records.filter((r) => (r.flight?.number ?? "").trim().toUpperCase() === searchNumber);

  if (req.location) {
    const needle = req.location.toLowerCase();
    matched = matched.filter((r) => {
      const pickup = r.fromAddress?.name ?? r.from?.name ?? "";
      const dest = r.toAddress?.name ?? r.to?.name ?? "";
      return pickup.toLowerCase().includes(needle) || dest.toLowerCase().includes(needle);
    });
  }

  // Map each matched reservation to a candidate with all disambiguation-worthy
  // verified details. Duplicate records (same reservation id) are collapsed so
  // the agent never presents the same trip twice. Local pickup time is derived
  // from the reservation's own Moovex timezone (never converted by the model).
  const seen = new Set<string>();
  const candidates: FindCrewTripResult["candidates"] = matched
    .map((r) => {
      const scheduledUtc = r.date != null ? new Date(r.date * 1000).toISOString() : (r.tripDetails?.plannedPickupTime != null ? new Date(r.tripDetails.plannedPickupTime * 1000).toISOString() : null);
      const epochSec = r.date != null ? r.date : (r.tripDetails?.plannedPickupTime ?? null);
      return {
        reservationId: String(r.id),
        tripId: r.tripId != null ? String(r.tripId) : r.tripDetails?.id != null ? String(r.tripDetails.id) : null,
        pickupLocation: r.fromAddress?.name ?? r.from?.name ?? null,
        dropoffLocation: r.toAddress?.name ?? r.to?.name ?? null,
        scheduledPickupTime: scheduledUtc,
        scheduledPickupTimeLocal: epochSec != null ? (unixToLocalIso(epochSec, r.timezone) ?? null) : null,
        pickupTimezone: r.timezone ?? null,
        reservationStatus: r.status ?? null,
        statusCategory: categorizeTripStatus(r.status ?? null),
      };
    })
    .filter((c) => (seen.has(c.reservationId) ? false : (seen.add(c.reservationId), true)));

  if (candidates.length === 0) {
    const body: FindCrewTripResult = {
      ...base,
      status: "not_found",
      reservationId: null,
      tripId: null,
      pickupLocation: null,
      dropoffLocation: null,
      scheduledPickupTime: null,
      scheduledPickupTimeLocal: null,
      pickupTimezone: null,
      reservationStatus: null,
      statusCategory: "unknown",
      airlineAlias: null,
      requiresClarification: false,
      clarificationQuestion: null,
      candidates: [],
    };
    return { httpStatus: 200, body };
  }

  // A canceled or already-completed trip cannot be a caller's pickup option.
  // When several reservations matched but only one is still bookable, resolve
  // to it; if none are bookable, keep every candidate (with its real status)
  // so the agent can tell the caller the truth.
  const bookable = candidates.length > 1 ? actionable(candidates) : candidates;

  if (bookable.length === 1) {
    const only = bookable[0];
    const body: FindCrewTripResult = {
      ...base,
      status: "found",
      reservationId: only.reservationId,
      tripId: only.tripId,
      pickupLocation: only.pickupLocation,
      dropoffLocation: null,
      scheduledPickupTime: only.scheduledPickupTime,
      scheduledPickupTimeLocal: only.scheduledPickupTimeLocal,
      pickupTimezone: only.pickupTimezone,
      reservationStatus: only.reservationStatus,
      statusCategory: categorizeTripStatus(only.reservationStatus),
      airlineAlias,
      requiresClarification: false,
      clarificationQuestion: null,
      candidates: [],
    };
    // Dropoff comes from the reservation single record when available.
    const raw = records.find((r) => String(r.id) === only.reservationId);
    if (raw) {
      body.dropoffLocation = raw.toAddress?.name ?? raw.to?.name ?? null;
    }
    return { httpStatus: 200, body };
  }

  const body: FindCrewTripResult = {
    ...base,
    status: "multiple_matches",
    reservationId: null,
    tripId: null,
    pickupLocation: null,
    dropoffLocation: null,
    scheduledPickupTime: null,
    scheduledPickupTimeLocal: null,
    pickupTimezone: null,
    reservationStatus: null,
    statusCategory: "unknown",
    airlineAlias,
    requiresClarification: true,
    clarificationQuestion: buildClarificationQuestion(req.flightNumber, candidates),
    // Only bookable trips are offered as options; when none are bookable, all
    // candidates (with their statuses) are returned so the caller learns why.
    candidates: bookable.length > 0 ? bookable : candidates,
  };
  return { httpStatus: 200, body };
}
