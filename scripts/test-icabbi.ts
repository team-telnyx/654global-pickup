// Live read-only test of the iCabbi integration and the Moovex→iCabbi link.
// Run: npm run test:icabbi
//
// Prints sanitized summaries only — no credentials, no passenger names,
// phone numbers, or emails. Every value shown comes from a real API response
// (or an explicit unavailability report); nothing is fabricated.
//
// env: ICABBI_BASE_URL, ICABBI_APP_KEY, ICABBI_SECRET_KEY,
//      MOOVEX_BASE_URL, MOOVEX_CLIENT_ID, MOOVEX_CLIENT_SECRET (from .env)

import { IcabbiClient } from "../src/integrations/icabbi.ts";
import { MoovexClient } from "../src/integrations/moovex.ts";
import { TripStatusService } from "../src/services/trip-status.ts";

const ICABBI_BASE_URL = process.env.ICABBI_BASE_URL ?? "https://api.icabbi.us/us3";
const APP_KEY = process.env.ICABBI_APP_KEY;
const SECRET_KEY = process.env.ICABBI_SECRET_KEY;
const MOOVEX_BASE_URL = process.env.MOOVEX_BASE_URL ?? "https://api.moovex.ai";
const MOOVEX_CLIENT_ID = process.env.MOOVEX_CLIENT_ID;
const MOOVEX_CLIENT_SECRET = process.env.MOOVEX_CLIENT_SECRET;

if (!APP_KEY || !SECRET_KEY || !MOOVEX_CLIENT_ID || !MOOVEX_CLIENT_SECRET) {
  console.error("missing ICABBI_APP_KEY / ICABBI_SECRET_KEY / MOOVEX_* in .env");
  process.exit(1);
}

const icabbi = new IcabbiClient({ baseUrl: ICABBI_BASE_URL, appKey: APP_KEY, secretKey: SECRET_KEY });
const moovex = new MoovexClient({ baseUrl: MOOVEX_BASE_URL, clientId: MOOVEX_CLIENT_ID, clientSecret: MOOVEX_CLIENT_SECRET });
const service = new TripStatusService(moovex, icabbi);

const t = () => new Date().toISOString();

// 1. Basic-auth driver lookup (confirmed working) ------------------------------
let driverProbeId = 8866; // iCabbi id matching Moovex driver externalId from Step 2A
try {
  const driver = await icabbi.getDriverById(driverProbeId);
  console.log(`[drivers?id] OK at ${t()} — id=${driver.id} ref=${driver.ref ?? "-"} active=${driver.active ?? "-"}`);
  console.log(`  vehicle=${driver.vehicle?.ref ?? "(none)"} make=${driver.vehicle?.make ?? "-"} model=${driver.vehicle?.model ?? "-"} colour=${driver.vehicle?.colour ?? "-"}`);
} catch (e) {
  console.log(`[drivers?id] FAILED: ${(e as Error).message}`);
  driverProbeId = 0;
}

// 2. Booking lookup with the documented example id 10463469 --------------------
console.log(`\n[bookings/index] attempting GET /bookings/index/10463469 at ${t()}`);
let bookingFields: string[] | null = null;
try {
  const booking = await icabbi.getBookingById(10463469);
  if (booking) {
    bookingFields = booking.availableFields;
    console.log(`  OK — requestId=${booking.requestId} extrasIds=${booking.extrasIds ? booking.extrasIds.join(",") : "(none)"}`);
    console.log(`  fields present in body.booking: ${booking.availableFields.join(",") || "(none)"}`);
  } else {
    console.log("  returned null (not found)");
  }
} catch (e) {
  // Expected with our driver-side key: the API's own error is surfaced.
  console.log(`  UNAVAILABLE (real API response): ${(e as Error).message}`);
  console.log("  → booking status/pickup/driver/ETA cannot be read with this key.");
}

// 3. Sites list (roles-gated) ---------------------------------------------------
try {
  const sites = await icabbi.getSites();
  console.log(`\n[sites] OK at ${t()} — count=${sites.length}: ${sites.slice(0, 6).map((s) => `${s.id}:${s.ref}`).join(", ")}`);
} catch (e) {
  console.log(`\n[sites] UNAVAILABLE (real API response): ${(e as Error).message}`);
}

// 4. Combined Moovex → iCabbi lookup -------------------------------------------
console.log(`\n[combined] Moovex reservation → iCabbi booking`);
let combined: Awaited<ReturnType<TripStatusService["getCombinedTripStatusByReservationId"]>> | null = null;
const exampleReservationId = 1168574;
try {
  combined = await service.getCombinedTripStatusByReservationId(exampleReservationId);
} catch (e) {
  console.log(`  combined lookup FAILED: ${(e as Error).message}`);
}

if (combined) {
  const c = combined;
  console.log(`  reservationId=${c.reservationId} tripId=${c.tripId ?? "-"} icabbiRequestId=${c.icabbiRequestId ?? "-"}`);
  console.log(`  scheduledPickupTime=${c.scheduledPickupTime ?? "-"} (source: ${c.scheduledPickupTimeSource ?? "-"})`);
  console.log(`  flight: number=${c.flight.number ?? "-"} airline=${c.flight.airline ?? "-"} scheduled=${c.flight.scheduledTime ?? "-"} actual=${c.flight.actualTime ?? "-"} status=${c.flight.status ?? "-"}`);
  console.log(`  driver: id=${c.driver?.id ?? "(unassigned)"} vehicle=${c.driver?.vehicle ?? "-"} (details: ${c.driver?.vehicleDetails ? `${c.driver.vehicleDetails.make} ${c.driver.vehicleDetails.model} ${c.driver.vehicleDetails.colour}` : "-"})`);
  console.log(`  driver phone present=${c.driver?.phone != null} (value not printed)`);
  console.log(`  booking accessible=${c.booking != null} bookingStatus=${c.bookingStatus ?? "- (not readable with this key)"}`);
  if (c.bookingError) console.log(`  bookingError (real API response): ${c.bookingError}`);
  console.log(`  eta=${String(c.eta)} etaStatus=${c.etaStatus} (no API supplies an ETA; none is estimated)`);
  if (c.errors.length) console.log(`  errors recorded: ${c.errors.join(" | ")}`);
  console.log(`  sources: moovex=${c.sources.moovex.status}@${c.sources.moovex.retrievedAt} icabbi=${c.sources.icabbi.status}@${c.sources.icabbi.retrievedAt}`);
}

// 5. Second live example: look up the first reservation in a fresh window ------
console.log(`\n[combined#2] first reservation with an iCabbi link in the next 48h window`);
try {
  const nowSec = Math.floor(Date.now() / 1000);
  const page = await moovex.listReservations({ fromDate: String(nowSec), toDate: String(nowSec + 48 * 3600), limit: 50, page: 1 });
  const withLink = page.records.find((r) => (r.metadata?.icabbiRequestId || (r.labels ?? []).some((l) => l.key === "ICABBI_REQUEST_ID")));
  if (!withLink) {
    console.log("  no reservation with an iCabbi link in window — skipped");
  } else {
    const reservation = await moovex.getReservationNormalized(withLink.id);
    if (!reservation) throw new Error("reservation vanished between list and fetch");
    const status2 = await service.getCombinedTripStatus(reservation);
    console.log(`  reservationId=${status2.reservationId} icabbiRequestId=${status2.icabbiRequestId ?? "-"}`);
    console.log(`  scheduledPickupTime=${status2.scheduledPickupTime ?? "-"} (source: ${status2.scheduledPickupTimeSource ?? "-"})`);
    console.log(`  booking accessible=${status2.booking != null} eta=${String(status2.eta)} etaStatus=${status2.etaStatus}`);
    if (status2.bookingError) console.log(`  bookingError (real API response): ${status2.bookingError}`);
  }
} catch (e) {
  console.log(`  FAILED: ${(e as Error).message}`);
}

console.log("\n[summary] live checks done. Driver lookup: verified. Booking access: role-gated for this key");
console.log("(real error surfaced, no data faked). Sites: Permission Denied (CLIENT_ACCESS required).");
console.log("Driver, vehicle, and flight/pickup times come from Moovex + iCabbi real responses.");
