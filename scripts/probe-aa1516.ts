// READ-ONLY investigation probe for AA1516 (Cohen's test-case discrepancy).
// Performs GET-only Moovex lookups via the existing integration. No writes,
// no notifications, no webhook calls. Safe to run repeatedly.
// Run: node --env-file=.env scripts/probe-aa1516.ts
import { MoovexClient } from "../src/integrations/moovex.ts";
import { executeFindCrewTrip } from "../src/tools/find-crew-trip.ts";
import { executeGetTripStatus } from "../src/tools/get-trip-status.ts";
import type { ToolRuntime } from "../src/tools/types.ts";

const env = (k: string) => process.env[k] ?? "";
const moovex = new MoovexClient({
  baseUrl: env("MOOVEX_BASE_URL") || "https://api.moovex.ai",
  clientId: env("MOOVEX_CLIENT_ID"),
  clientSecret: env("MOOVEX_CLIENT_SECRET"),
});
import { TripStatusService } from "../src/services/trip-status.ts";
const tripStatus = new TripStatusService(moovex, { getBookingById: async () => null } as any);
const runtime = { moovex, tripStatus, icabbi: {}, icabbiTracking: {}, makeCurbside: undefined } as unknown as ToolRuntime;

const iso = (s: unknown) => {
  if (s == null || s === "" || s === "?") return null;
  const ts = typeof s === "number" ? s : Date.parse(String(s));
  return Number.isFinite(ts) ? new Date(ts).toISOString() : String(s);
};

function dumpReservation(r: Record<string, unknown>, label: string) {
  console.log(`  [${label}] id=${r.id} tripId=${r.tripId ?? r.tripDetails?.id ?? "?"} status=${r.status ?? "?"}`);
  console.log(`    flight=${JSON.stringify(r.flight ?? null)}`);
  console.log(`    from=${r.fromAddress?.name ?? r.from?.name ?? "?"}`);
  console.log(`    to=${r.toAddress?.name ?? r.to?.name ?? "?"}`);
  console.log(`    date(unix)=${r.date ?? "?"} → ${iso(r.date != null ? Number(r.date) * 1000 : null)}`);
  console.log(`    plannedPickupTime=${r.tripDetails?.plannedPickupTime ?? "?"} timezone=${r.timezone ?? "?"}`);
  console.log(`    driver=${JSON.stringify(r.driver ?? r.tripDetails?.driver ?? null)}`);
  const md = (r.metadata ?? {}) as Record<string, unknown>;
  console.log(`    metadata keys=${Object.keys(md).length ? Object.keys(md).join(",") : "(none)"}`);
  if (md.icabbiTrackingUrl) console.log(`    trackingUrl=${md.icabbiTrackingUrl}`);
  console.log(`    notes=${JSON.stringify(r.notes ?? null)?.slice(0, 200)}`);
  console.log(`    raw keys=${Object.keys(r).join(",")}`);
}

console.log("=== 1) executeFindCrewTrip AA1516 — DEFAULT window (today UTC ±1 day) ===");
const today = new Date().toISOString().slice(0, 10);
console.log("  today(UTC):", today);
const r1 = await executeFindCrewTrip({ flightNumber: "AA1516" }, runtime);
console.log("  httpStatus:", r1.httpStatus);
console.log("  body:", JSON.stringify(r1.body, null, 2).slice(0, 2000));

console.log("\n=== 2) executeFindCrewTrip AA1516 — HISTORICAL Nov 13 (explicit pickupDate) ===");
const r2 = await executeFindCrewTrip({ flightNumber: "AA1516", pickupDate: "2026-11-13" }, runtime);
console.log("  httpStatus:", r2.httpStatus);
console.log("  body:", JSON.stringify(r2.body, null, 2).slice(0, 3000));

console.log("\n=== 3) RAW listReservations AA1516 — WIDE window Nov 10–20 (server-side flight filter) ===");
const wide = await moovex.listReservations({
  fromDate: String(Math.floor(Date.parse("2026-11-10T00:00:00Z") / 1000)),
  toDate: String(Math.floor(Date.parse("2026-11-21T00:00:00Z") / 1000)),
  limit: 100,
  page: 1,
  flightNumber: "AA1516",
});
console.log("  totalResults:", wide.totalResults, "totalPages:", wide.totalPages, "records:", wide.records.length);
console.log("  COMPACT LIST (id | status | dateUTC | from→to | driver):");
for (const r of wide.records) {
  const rec = r as unknown as Record<string, any>;
  const d = rec.date != null ? new Date(Number(rec.date) * 1000).toISOString() : "?";
  console.log(`    ${rec.id} | ${rec.status} | ${d} | ${String(rec.fromAddress?.name ?? "").slice(0, 32)} -> ${String(rec.toAddress?.name ?? "").slice(0, 28)} | ${rec.driver?.name ?? null}`);
}
const first = wide.records[0] as unknown as Record<string, unknown>;
console.log("  FIRST RECORD FULL:", JSON.stringify(first, null, 1).slice(0, 1200));

console.log("\n=== 3b) NARROW window (tool default: today UTC ±1 = Nov 16 00:00Z – Nov 18 23:59:59Z) ===");
const narrow = await moovex.listReservations({
  fromDate: "1794844800",
  toDate: "1795017599",
  limit: 100,
  page: 1,
  flightNumber: "AA1516",
});
console.log("  totalResults:", narrow.totalResults, "records:", narrow.records.length);
for (const r of narrow.records) {
  const rec = r as unknown as Record<string, any>;
  const d = rec.date != null ? new Date(Number(rec.date) * 1000).toISOString() : "?";
  console.log(`    ${rec.id} | ${rec.status} | ${d} | ${String(rec.fromAddress?.name ?? "").slice(0, 32)} -> ${String(rec.toAddress?.name ?? "").slice(0, 28)}`);
}

console.log("\n=== 4) RAW listTrips AA1516 — same wide window (trip-level view) ===");
const trips = await moovex.listTrips({
  fromDate: String(Math.floor(Date.parse("2026-11-10T00:00:00Z") / 1000)),
  toDate: String(Math.floor(Date.parse("2026-11-21T00:00:00Z") / 1000)),
  limit: 100,
  page: 1,
  flightNumber: "AA1516",
});
console.log("  totalResults:", trips.totalResults, "records:", trips.records.length);
for (const t of trips.records.slice(0, 5)) {
  const rec = t as unknown as Record<string, unknown>;
  console.log(`  trip id=${rec.id} status=${rec.status ?? "?"} driver=${JSON.stringify(rec.driver ?? null)}`);
  console.log(`    from=${(rec as any).fromAddress?.name ?? "?"} to=${(rec as any).toAddress?.name ?? "?"}`);
  console.log(`    date=${rec.date ?? "?"} → ${iso((Number(rec.date) || 0) * 1000)}`);
}

console.log("\n=== 5) get_trip_status on the currently bookable + recent AA1516 reservations ===");
const interesting = ["1158446", "1169562", "1158458", "1158379"];
for (const rid of interesting) {
  const res = await executeGetTripStatus({ reservationId: rid }, runtime);
  console.log(`  reservation ${rid} → http ${res.httpStatus}`);
  const body = res.body as Record<string, unknown>;
  console.log("   ", JSON.stringify(body, null, 1).slice(0, 1100).replace(/\n/g, "\n    "));
}

console.log("\n=== 6) Vehicle + tracking fields on key reservations ===");
for (const rid of interesting) {
  const r = await moovex.getReservation(rid);
  if (!r) { console.log(`  ${rid}: not found`); continue; }
  const rec = r as unknown as Record<string, any>;
  console.log(`  ${rid} status=${rec.status} vehicle=${JSON.stringify(rec.vehicle)} availableVehicles=${JSON.stringify((rec.availableVehicles ?? []).map((v: any) => v.name))}`);
  console.log(`    labels=${JSON.stringify((rec.labels ?? []).map((l: any) => `${l.key}=${l.value}`))}`);
  console.log(`    metadata=${JSON.stringify(rec.metadata ?? null)}`);
}

console.log("\n=== 7) Trip-level detail (getTrip) for the two same-day trips ===");
for (const tid of ["1168789", "1180399"]) {
  const t = await moovex.getTrip(tid);
  if (!t) { console.log(`  trip ${tid}: not found`); continue; }
  const rec = t as unknown as Record<string, any>;
  console.log(`  trip ${tid} status=${rec.status} vehicle=${JSON.stringify(rec.vehicle)} driver=${JSON.stringify(rec.driver?.name ?? rec.driver)}`);
  const keys = Object.keys(rec);
  const etaKeys = keys.filter((k) => /eta|time|duration|track|position|location/i.test(k));
  console.log(`    eta-ish keys: ${etaKeys.join(", ")}`);
  for (const k of etaKeys) console.log(`      ${k}=${JSON.stringify((rec as any)[k])?.slice(0, 200)}`);
}
