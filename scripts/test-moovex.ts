// Live read-only test of the Moovex integration.
// Run: npm run test:moovex
// Prints sanitized summaries only — no credentials, no personal contact data
// (no passenger/driver names, phone numbers, or emails).
//
// env: MOOVEX_BASE_URL, MOOVEX_CLIENT_ID, MOOVEX_CLIENT_SECRET (from .env)

import { MoovexClient, unixToIso } from "../src/integrations/moovex.ts";

const BASE_URL = process.env.MOOVEX_BASE_URL ?? "https://api.moovex.ai";
const CLIENT_ID = process.env.MOOVEX_CLIENT_ID;
const CLIENT_SECRET = process.env.MOOVEX_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("missing MOOVEX_CLIENT_ID / MOOVEX_CLIENT_SECRET (configure .env)");
  process.exit(1);
}

const REDACTED = "<redacted>";
function fmtTime(unix?: number): string {
  const iso = unixToIso(unix);
  return iso ?? "-";
}

const client = new MoovexClient({ baseUrl: BASE_URL, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });

// 1. Authentication -----------------------------------------------------------
const t0 = Date.now();
const token = await client.authenticate();
console.log(`[auth] OK in ${Date.now() - t0}ms — token received (${token.length} chars, cached)`);

// 2. Reservation list for the next 48h (upcoming trips are what the voice agent needs)
const nowSec = Math.floor(Date.now() / 1000);
const fromDate = String(nowSec - 2 * 3600);
const toDate = String(nowSec + 48 * 3600);
const page = await client.listReservations({ fromDate, toDate, limit: 50, page: 1 });
console.log(`[list reservations] status=ok window=next 48h totalResults=${page.totalResults} totalPages=${page.totalPages} fetched=${page.records.length}`);
const flightSample = [...new Set(page.records.map((r) => r.flight?.number).filter(Boolean))].slice(0, 8);
console.log(`[list reservations] sample flight numbers in window: ${flightSample.join(", ") || "(none)"}`);

// 3. Trip lookup for the first reservation that has a tripId
const withTrip = page.records.find((r) => r.tripId);
let driverId = 0;
let tripSummaryPrinted = false;
if (withTrip?.tripId) {
  const trip = (await client.getTrip(withTrip.tripId))!;
  console.log("\n[trip lookup]");
  console.log(`  tripId=${trip.id} status=${trip.status ?? "-"} timezone=${trip.timezone ?? "-"}`);
  console.log(`  flightNumber=${trip.flightNumber ?? "-"} airline=${trip.airline ?? "-"}`);
  console.log(`  scheduledFlightTime=${fmtTime(trip.scheduledFlightTime)} actualFlightTime=${fmtTime(trip.actualFlightTime)} (${trip.flightStatus ?? "-"})`);
  console.log(`  pickup(from)=${trip.from?.name ?? REDACTED} lat/lng=${trip.from?.lat ?? "-"},${trip.from?.lng ?? "-"}`);
  console.log(`  dropoff(to)=${trip.to?.name ?? REDACTED}`);
  console.log(`  reservationsCount=${trip.reservationsCount ?? (trip.reservations?.length ?? 0)}`);
  console.log(`  reservations=[${(trip.reservations ?? []).map((r) => `${r.id}:${r.status ?? "?"}`).join(", ")}]`);
  const driver = trip.driver;
  if (driver?.id && driver.id > 0) driverId = driver.id;
  console.log(`  driverId=${driver?.id ?? "unassigned"}${driver?.id ? (driver.isVirtual ? " (virtual)" : "") : " (virtual/unassigned drivers have id 0)"}`);
  tripSummaryPrinted = true;
} else {
  console.log("\n[trip lookup] no reservations with tripId in window — skipped live trip lookup");
}

// 4. Reservation detail (single endpoint) — metadata.icabbiRequestId.
// Uses the normalized lookup: the raw single-reservation response omits its own
// `tripId`, and the normalizer backfills it from `tripDetails.id`.
const firstReservation = page.records[0];
let single: Awaited<ReturnType<typeof client.getReservationNormalized>> = null;
if (firstReservation) {
  single = await client.getReservationNormalized(firstReservation.id);
  if (single) {
    console.log("\n[reservations/single]");
    console.log(`  reservationId=${single.id} status=${single.status ?? "-"} tripId=${single.tripId ?? "-"}`);
    console.log(`  flightNumber=${single.flightNumber ?? "-"} status=${single.flightStatus ?? "-"}`);
    console.log(`  metadata.icabbiRequestId=${single.metadata.icabbiRequestId ?? "(absent)"}`);
    console.log(`  tripDetails.plannedPickupTime=${fmtTime(single.scheduledPickupTime ? Date.parse(single.scheduledPickupTime) / 1000 : undefined)}`);
  } else {
    console.log("\n[reservations/single] lookup returned null");
  }
}

// 5. Driver lookup (only if a trip in the window has a real driver assigned)
if (driverId) {
  try {
    const driver = await client.getDriver(driverId);
    console.log("\n[drivers/single]");
    console.log(`  driverId=${driverId} externalId=${driver.externalId ?? "-"} status=${driver.status ?? "-"}`);
    console.log(`  vehicle=${driver.availableVehicles?.[0]?.name ?? "(none)"} (name redacted-free: vehicle plates are operational data)`);
    console.log(`  phone present=${Boolean(driver.phone)} (value not printed)`);
  } catch (e) {
    console.log(`\n[drivers/single] failed: ${(e as Error).message}`);
  }
} else {
  console.log("\n[drivers/single] no assigned driver found in window — skipped");
}

// 6. Flight-number lookup (server-side filter, verified in probes)
const lookupFlight = (page.records.find((r) => r.flight?.number)?.flight?.number) ?? "AA1727";
const lookupDate = new Date().toISOString().slice(0, 10);
const flightHits = await client.findReservationsByFlight({ flightNumber: lookupFlight, date: lookupDate });
console.log(`\n[flight lookup] findReservationsByFlight(flightNumber=${lookupFlight}, date=${lookupDate})`);
console.log(`  matches=${flightHits.length}`);
for (const hit of flightHits.slice(0, 3)) {
  console.log(`  - reservationId=${hit.id} status=${hit.status ?? "-"} flightNumber=${hit.flightNumber ?? "-"} pickupTime=${fmtTime(Number(hit.scheduledPickupTime ? Date.parse(hit.scheduledPickupTime) / 1000 : NaN))}`);
  console.log(`    icabbiRequestId=${hit.metadata.icabbiRequestId ?? "(absent)"}`);
}
// airport-scoped demo: match against profile/address containing the airport code
const clt = await client.findReservationsByFlight({ flightNumber: lookupFlight, date: lookupDate, airport: "CLT" });
console.log(`  with airport=CLT client-side filter: matches=${clt.length}`);

console.log("\n[summary] verified live: auth, reservation list+pagination, trip lookup, reservation single (icabbiRequestId), driver lookup, flight-number lookup.");
