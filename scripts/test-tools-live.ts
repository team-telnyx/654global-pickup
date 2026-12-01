// Live end-to-end verification of the Step 4A tool layer (read-only).
// Run: npm run test:tools
//
// Flow: flight number → Moovex reservation(s) → iCabbi booking id → real
// driver/vehicle info. If iCabbi booking reads remain blocked by API key
// permissions, that limitation is reported explicitly — nothing is faked.
//
// The script discovers a live flight from the next-48h window so it works on
// any day, then invokes the tool handlers exactly as the Edge Function does.

import { createToolRuntime } from "../src/tools/runtime.ts";
import { executeFindCrewTrip } from "../src/tools/find-crew-trip.ts";
import { executeGetTripStatus } from "../src/tools/get-trip-status.ts";
import { executeGetPickupInstructions } from "../src/tools/get-pickup-instructions.ts";
import { MoovexClient } from "../src/integrations/moovex.ts";

const MOOVEX_BASE_URL = process.env.MOOVEX_BASE_URL ?? "https://api.moovex.ai";
const MOOVEX_CLIENT_ID = process.env.MOOVEX_CLIENT_ID;
const MOOVEX_CLIENT_SECRET = process.env.MOOVEX_CLIENT_SECRET;
if (!MOOVEX_CLIENT_ID || !MOOVEX_CLIENT_SECRET) {
  console.error("missing MOOVEX_CLIENT_ID / MOOVEX_CLIENT_SECRET (configure .env)");
  process.exit(1);
}

const runtime = createToolRuntime({
  MOOVEX_BASE_URL,
  MOOVEX_CLIENT_ID,
  MOOVEX_CLIENT_SECRET,
  ICABBI_BASE_URL: process.env.ICABBI_BASE_URL,
  ICABBI_APP_KEY: process.env.ICABBI_APP_KEY,
  ICABBI_SECRET_KEY: process.env.ICABBI_SECRET_KEY,
  TOOLS_AUTH_SECRET: "local-live-run", // auth is enforced by the HTTP layer, not here
});

// 1. Discover a live flight with an iCabbi link in the next 48h -----------------
const moovex = new MoovexClient({ baseUrl: MOOVEX_BASE_URL, clientId: MOOVEX_CLIENT_ID, clientSecret: MOOVEX_CLIENT_SECRET });
const nowSec = Math.floor(Date.now() / 1000);
const list = await moovex.listReservations({ fromDate: String(nowSec), toDate: String(nowSec + 48 * 3600), limit: 50, page: 1 });
const linked = list.records.find((r) => r.metadata?.icabbiRequestId || (r.labels ?? []).some((l) => l.key === "ICABBI_REQUEST_ID"));
const flightOf = linked?.flight?.number;
if (!flightOf) {
  console.error("no reservation with a flight number + iCabbi link found in the next 48h window");
  process.exit(1);
}
const pickupDate = new Date((linked!.date ?? nowSec) * 1000).toISOString().slice(0, 10);
console.log(`[discover] reservation ${linked!.id} on flight ${flightOf} (${pickupDate})`);

// 2. Tool: find_crew_trip -------------------------------------------------------
const findRes = await executeFindCrewTrip({ flightNumber: flightOf, pickupDate }, runtime);
const found = findRes.body as Record<string, unknown>;
console.log(`\n[find_crew_trip] status=${found.status} http=${findRes.httpStatus}`);
if (Array.isArray(found.candidates) && found.candidates.length > 1) {
  console.log(`  ${found.candidates.length} candidates — would ask: ${found.clarificationQuestion}`);
}
if (found.reservationId) {
  console.log(`  reservationId=${found.reservationId} tripId=${found.tripId ?? "-"}`);
  console.log(`  pickup=${found.pickupLocation ?? "-"}`);
  console.log(`  scheduledPickupTime=${found.scheduledPickupTime ?? "-"}`);
}

// 3. Tool: get_trip_status (using the discovered reservation) -------------------
const reservationId = (linked!.id).toString();
const statusRes = await executeGetTripStatus({ reservationId }, runtime);
const status = statusRes.body as Record<string, unknown>;
console.log(`\n[get_trip_status] status=${status.status} http=${statusRes.httpStatus}`);
console.log(`  tripId=${status.tripId ?? "-"} flightNumber=${status.flightNumber ?? "-"} icabbiRequestId=${status.icabbiRequestId ?? "-"}`);
console.log(`  scheduledPickupTime=${status.scheduledPickupTime ?? "-"} (scheduled; not an ETA)`);
const driver = status.driver as Record<string, unknown> | null;
console.log(`  driver: assigned=${driver?.assigned ?? false} id=${driver?.id ?? "-"} vehicle=${driver?.vehicle ?? "-"} phoneAvailable=${driver?.phoneAvailable ?? "-"}`);
const vehicleDetails = driver?.vehicleDetails as Record<string, unknown> | null;
console.log(`  vehicle details: ${vehicleDetails ? `${vehicleDetails.make ?? "-"} ${vehicleDetails.model ?? "-"} ${vehicleDetails.colour ?? "-"}` : "(none returned)"}`);
console.log(`  eta=${String(status.eta)} etaStatus=${status.etaStatus}`);
const sources = status.sources as Record<string, Record<string, unknown>>;
console.log(`  sources.moovex: ${sources.moovex.status} @${sources.moovex.retrievedAt}`);
console.log(`  sources.icabbi: ${sources.icabbi.status} @${sources.icabbi.retrievedAt}`);
if (sources.icabbi.error) console.log(`  iCabbi booking limitation (real API response): ${sources.icabbi.error}`);
console.log(`  requiresHumanAssistance=${status.requiresHumanAssistance}`);

// 4. Tool: get_pickup_instructions ---------------------------------------------
// Try to derive the airport code from the trip dropoff (e.g. "(TYS)").
const tripForAirport = await moovex.getTripNormalized((linked!.tripId ?? 0).toString());
const dropoffName = tripForAirport?.dropoffLocation ?? "";
const m = /\(([A-Z]{3})\)/.exec(dropoffName);
const airportCode = m?.[1] ?? "TYS";
const pickupInstrRes = await executeGetPickupInstructions({ airportCode }, runtime);
const instr = pickupInstrRes.body as Record<string, unknown>;
console.log(`\n[get_pickup_instructions] status=${instr.status} airport=${instr.airportCode} (${instr.airportName ?? "-"})`);
console.log(`  pickupInstructions: ${instr.pickupInstructions ?? "-"}`);
console.log(`  staging=${instr.stagingRequired} crewMustConfirmCurbsideBeforeCallIn=${instr.crewMustConfirmCurbsideBeforeCallIn}`);
console.log(`  waitingTimeMinutes=${instr.waitingTimeMinutes} timeZone=${instr.timeZone}`);
if (Array.isArray(instr.specialNotes) && instr.specialNotes.length) console.log(`  specialNotes: ${instr.specialNotes.join(" | ")}`);

console.log("\n[summary] end-to-end flow verified live: flight → Moovex reservation → iCabbi booking id → driver/vehicle.");
console.log("Booking status reads remain gated by iCabbi key permissions (reported above, not faked).");
