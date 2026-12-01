// READ-ONLY: verify remaining shortlisted flights through find_crew_trip (GET-only).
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

for (const fn of ["AA0525", "DL2515", "DL2939", "OO4063"]) {
  const res = await executeFindCrewTrip({ flightNumber: fn }, runtime);
  const body = res.body as Record<string, unknown>;
  console.log(`\n=== ${fn} ===`);
  console.log("  status:", body.status, "| requiresClarification:", body.requiresClarification);
  console.log("  resolved:", JSON.stringify({
    reservationId: body.reservationId, tripId: body.tripId,
    pickupLocation: body.pickupLocation,
    scheduledPickupTime: body.scheduledPickupTime,
    scheduledPickupTimeLocal: body.scheduledPickupTimeLocal,
    pickupTimezone: body.pickupTimezone,
    reservationStatus: body.reservationStatus, statusCategory: body.statusCategory,
  }));
  if (Array.isArray(body.candidates)) {
    for (const c of body.candidates as any[]) {
      console.log(`  cand: res=${c.reservationId} trip=${c.tripId} status=${c.reservationStatus} pickup="${c.pickupLocation}" at=${c.scheduledPickupTimeLocal}`);
    }
  }
}
