// READ-ONLY: find live RDU (fallback CLT/MEM) airport pickup trips for Step 5A testing.
// GET-only Moovex calls. No writes, no confirm_curbside, no webhook calls.
import { MoovexClient } from "../src/integrations/moovex.ts";
import { executeFindCrewTrip } from "../src/tools/find-crew-trip.ts";
import type { ToolRuntime } from "../src/tools/types.ts";

const env = (k: string) => process.env[k] ?? "";
const moovex = new MoovexClient({
  baseUrl: env("MOOVEX_BASE_URL") || "https://api.moovex.ai",
  clientId: env("MOOVEX_CLIENT_ID"),
  clientSecret: env("MOOVEX_CLIENT_SECRET"),
});
const runtime = { moovex, icabbi: {}, icabbiTracking: {} } as unknown as ToolRuntime;

const now = Date.now();
const nowIso = new Date(now).toISOString();
console.log("probe time (UTC):", nowIso);

const MARKERS: Array<{ label: string; match: RegExp; airports: string[] }> = [
  { label: "RDU", match: /raleigh|(?<!richmond-)durham|\brdu\b/i, airports: ["RDU"] },
  { label: "CLT", match: /charlotte|\bclt\b/i, airports: ["CLT"] },
  { label: "MEM", match: /memphis|\bmem\b(?!orial)/i, airports: ["MEM"] },
];

// Query per UTC day from now through +4 days (RDU exhausted in 48h; widen for CLT/MEM).
async function collect(matcher: (hay: string) => boolean) {
  const seen = new Map<string, Record<string, any>>();
  const dayStarts: Array<[number, number]> = [];
  for (let d = -1; d <= 4; d++) {
    const fromMs = now + d * 86_400_000;
    dayStarts.push([fromMs, fromMs + 86_400_000]);
  }
  for (const [fromMs, toMs] of dayStarts) {
    const page = await moovex.listReservations({
      fromDate: String(Math.floor(fromMs / 1000)),
      toDate: String(Math.floor(toMs / 1000) - 1),
      limit: 100,
      page: 1,
    });
    for (const r of page.records) {
      const rec = r as unknown as Record<string, any>;
      const hay = `${rec.fromAddress?.name ?? ""} ${rec.toAddress?.name ?? ""}`;
      if (matcher(hay)) seen.set(String(rec.id), rec);
    }
  }
  return seen;
}

const results: Record<string, Array<Record<string, any>>> = {};
for (const { label, match } of MARKERS) {
  const seen = await collect((hay) => match.test(hay));
  console.log(`\n=== ${label}: ${seen.size} reservations found (window: now → +4 days) ===`);
  const actionable: Array<Record<string, any>> = [];
  for (const [id, r] of seen) {
    const from = String(r.fromAddress?.name ?? "");
    const to = String(r.toAddress?.name ?? "");
    const when = r.date != null ? new Date(Number(r.date) * 1000).toISOString() : "?";
    const status = String(r.status ?? "");
    const driver = r.driver ?? null;
    const airportPickup = match.test(from);
    const actionableStatus = !["canceled", "dropped", "noshow", "no show", "completed"].includes(status.toLowerCase());
    const driverOk = driver && driver.id && Number(driver.id) > 0;
    console.log(`  ${id} | ${status} | ${when} | from="${from.slice(0, 30)}" | flight=${r.flight?.number ?? "?"} | driver=${driver ? `${driver.id}/${driver.name}` : "none"} | airportPickup=${airportPickup}`);
    if (airportPickup && actionableStatus && driverOk) actionable.push(r);
  }
  console.log(`  → ${actionable.length} actionable ${label} airport-pickup candidate(s)`);
  results[label] = actionable;
}

// Verify find_crew_trip resolves each candidate's flight.
for (const [label, candidates] of Object.entries(results)) {
  const flightNumbers = [...new Set(candidates.map((r: any) => String(r.flight?.number ?? "")).filter(Boolean))].slice(0, 5);
  for (const fn of flightNumbers) {
    console.log(`\n=== find_crew_trip ${fn} (${label}; default window = today UTC ±1) ===`);
    const res = await executeFindCrewTrip({ flightNumber: fn }, runtime);
    const body = res.body as Record<string, unknown>;
    console.log("  httpStatus:", res.httpStatus, "| status:", body.status, "| requiresClarification:", body.requiresClarification);
    console.log("  resolved:", JSON.stringify({
      reservationId: body.reservationId,
      tripId: body.tripId,
      pickupLocation: body.pickupLocation,
      scheduledPickupTime: body.scheduledPickupTime,
      scheduledPickupTimeLocal: body.scheduledPickupTimeLocal,
      pickupTimezone: body.pickupTimezone,
      reservationStatus: body.reservationStatus,
      statusCategory: body.statusCategory,
    }));
    if (body.candidates) console.log("  candidates:", JSON.stringify(body.candidates).slice(0, 300));
  }
}
