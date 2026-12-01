// Combined Moovex ↔ iCabbi trip status — Telnyx Edge Runtime compatible.
//
// Sources:
//   • Moovex is the trip/reservation source of record (flight, pickup time,
//     driver assignment).
//   • iCabbi is the dispatch/booking source (booking record, driver ref,
//     vehicle details).
//
// Rules enforced here:
//   • Every response carries the data source and retrieval timestamp so
//     freshness can be verified downstream.
//   • No field is ever fabricated: if a value is not available from a real
//     API response it is null, with an explicit status/error recorded.
//   • Scheduled pickup times are kept distinct from driver-arrival/ETA data.
//     A live ETA is used only when the iCabbi track-my-taxi API itself
//     supplies a positive `eta` value — never an estimate.

import type {
  NormalizedReservation,
  NormalizedTrip,
  MoovexClient,
} from "../integrations/moovex.ts";
import { unixToLocalIso } from "../integrations/moovex.ts";
import {
  IcabbiClient,
  IcabbiError,
  type IcabbiBooking,
  type NormalizedIcabbiDriver,
  normalizeIcabbiDriver,
} from "../integrations/icabbi.ts";
import {
  IcabbiTrackingClient,
  type TrackingPollResult,
  type TrackingState,
} from "../integrations/icabbi-tracking.ts";

// ── Status translation (guide §8) ─────────────────────────────────────────────

/**
 * Plain-language category for the agent: the agent NEVER speaks the raw
 * status ("routed", "new", "follow-on") — it translates from this category:
 *   on_file    → "Your reservation is on file."
 *   en_route   → "Your driver is on the way and will be there in
 *                 approximately [X] to [Y] minutes." (range from live ETA)
 *   arrived    → "Your driver has arrived and should be at the pickup
 *                 momentarily." (approved interim wording, Nov 16)
 *   follow_on  → "Your driver is finishing their current trip and will be on
 *                 the way to you shortly."
 *   canceled   → hand off to a live agent; never tell the crew they have no
 *                ride (a canceled status can be a data error).
 *   completed / no_show → the trip is over — no pickup option.
 * Live tracking (iCabbi) is the most current signal, so it wins over the
 * reservation status when present.
 */
export type TripStatusCategory =
  | "on_file"
  | "en_route"
  | "arrived"
  | "follow_on"
  | "canceled"
  | "completed"
  | "no_show"
  | "unknown";

export function categorizeTripStatus(
  reservationStatus: string | null,
  tracking?: { ok: boolean; state: string } | null,
): TripStatusCategory {
  const trackingState = tracking?.ok ? (tracking.state as TrackingState) : null;
  if (trackingState === "enroute") return "en_route";
  if (trackingState === "arrived" || trackingState === "passenger_contacted") return "arrived";
  if (trackingState === "completed") return "completed";
  if (trackingState === "cancelled") return "canceled";
  if (trackingState === "no_show") return "no_show";
  const raw = (reservationStatus ?? "").trim().toLowerCase();
  if (raw === "canceled" || raw === "cancelled") return "canceled";
  if (raw === "dropped" || raw === "completed") return "completed";
  if (raw === "noshow" || raw === "no show") return "no_show";
  if (raw.includes("follow")) return "follow_on";
  if (["routed", "new", "pending", "open", "booked"].includes(raw)) return "on_file";
  return "unknown";
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface SourceStatus {
  ok: boolean;
  /** ISO-8601 UTC timestamp of the live API call. */
  retrievedAt: string;
  /** Why the source is missing data, when it is. */
  status: "ok" | "skipped_missing_icabbi_request_id" | "error" | "skipped_no_trip";
  error?: string;
}

export interface CombinedDriverInfo {
  id: string | null;
  /** Driver name as stored in Moovex (source of the phone for dispatch). */
  name: string | null;
  phone: string | null;
  /** iCabbi vehicle ref when the driver is linked by Moovex externalId. */
  vehicle: string | null;
  vehicleDetails: { make: string | null; model: string | null; colour: string | null; reg: string | null } | null;
  /** Which API(ies) supplied the driver data. */
  sources: Array<"moovex" | "icabbi">;
}

export interface CombinedTripStatus {
  reservationId: string;
  tripId: string | null;
  icabbiRequestId: string | null;

  /** Scheduled pickup time from Moovex (planned, not an arrival estimate). */
  scheduledPickupTime: string | null;
  scheduledPickupTimeSource:
    | "moovex.trip.date"
    | "moovex.reservation.date"
    | "moovex.tripDetails.plannedPickupTime"
    | null;
  /** Local pickup time with offset (e.g. "2026-11-13T04:10:00-06:00") — what callers hear. */
  scheduledPickupTimeLocal: string | null;
  /** IANA timezone from Moovex (e.g. "America/Chicago"). */
  pickupTimezone: string | null;
  /** Raw Moovex reservation status (e.g. "routed", "canceled", "dropped"). */
  reservationStatus: string | null;
  /** Guide-translated category — the agent speaks from this, never the raw status. */
  statusCategory: TripStatusCategory;

  /** Flight data from Moovex (scheduled vs actual are separate fields). */
  flight: {
    number: string | null;
    airline: string | null;
    scheduledTime: string | null;
    actualTime: string | null;
    status: string | null;
  };
  /** Driver/vehicle assignment from Moovex (+ iCabbi vehicle details). */
  driver: CombinedDriverInfo | null;

  /** Booking status from iCabbi when the booking is accessible. */
  bookingStatus: string | null;
  booking: IcabbiBooking | null;

  /**
   * Live iCabbi track-my-taxi poll when Moovex provides a tracking link.
   * Driver PII (name/photo/phone/plate) is stripped inside the client.
   */
  tracking: TrackingPollResult | null;

  /**
   * ETA: only when the live iCabbi tracking API supplies a positive value.
   * Never estimated from coordinates or timestamps.
   */
  eta: number | null;
  etaStatus: "live" | "unavailable";
  /** Where the ETA came from, when it is live. */
  etaSource: string | null;

  /** iCabbi booking access diagnostics when the booking could not be read. */
  bookingError: string | null;

  /** Errors encountered while combining sources (never silent). */
  errors: string[];

  sources: {
    moovex: SourceStatus;
    icabbi: SourceStatus;
  };

  /** Top-level retrieval timestamp (ISO-8601 UTC). */
  retrievedAt: string;
}

// ── Service ──────────────────────────────────────────────────────────────────

export class TripStatusService {
  private readonly moovex: MoovexClient;
  private readonly icabbi: IcabbiClient;
  private readonly tracking: IcabbiTrackingClient;

  constructor(moovex: MoovexClient, icabbi: IcabbiClient, tracking?: IcabbiTrackingClient) {
    this.moovex = moovex;
    this.icabbi = icabbi;
    this.tracking = tracking ?? new IcabbiTrackingClient();
  }

  /**
   * Build one normalized trip-status object from a Moovex reservation:
   * reservation → (trip for driver assignment) + iCabbi booking lookup via
   * `metadata.icabbiRequestId` (falling back to the ICABBI_REQUEST_ID label,
   * which normalizeReservation already resolves).
   */
  async getCombinedTripStatus(
    reservation: NormalizedReservation,
    options: { trip?: NormalizedTrip | null } = {},
  ): Promise<CombinedTripStatus> {
    const errors: string[] = [];
    const now = () => new Date().toISOString();

    // ── Moovex side: trip (for driver assignment) ──────────────────────────
    let trip: NormalizedTrip | null = options.trip ?? null;
    const moovexStatus: SourceStatus = { ok: true, retrievedAt: now(), status: "ok" };
    if (trip) {
      moovexStatus.retrievedAt = now();
    } else if (reservation.tripId) {
      try {
        trip = await this.moovex.getTripNormalized(reservation.tripId);
      } catch (e) {
        errors.push(`moovex trip lookup failed: ${(e as Error).message}`);
        moovexStatus.ok = false;
        moovexStatus.status = "error";
        moovexStatus.error = (e as Error).message;
      }
    } else {
      moovexStatus.status = "skipped_no_trip";
    }

    // ── iCabbi side: booking via the Moovex↔iCabbi link ────────────────────
    const icabbiRequestId = reservation.metadata.icabbiRequestId ?? null;
    const icabbiStatus: SourceStatus = { ok: true, retrievedAt: now(), status: "ok" };
    let booking: IcabbiBooking | null = null;
    let bookingError: string | null = null;
    if (icabbiRequestId) {
      try {
        booking = await this.icabbi.getBookingById(icabbiRequestId);
      } catch (e) {
        if (e instanceof IcabbiError) {
          bookingError = e.message;
        } else {
          bookingError = `icabbi booking lookup failed: ${asMessage(e)}`;
        }
        errors.push(bookingError);
        icabbiStatus.ok = false;
        icabbiStatus.status = "error";
        icabbiStatus.error = bookingError;
      }
    } else {
      // The reservation genuinely has no iCabbi link — report accurately.
      icabbiStatus.ok = false;
      icabbiStatus.status = "skipped_missing_icabbi_request_id";
      const msg = "reservation has no metadata.icabbiRequestId (nor an ICABBI_REQUEST_ID label)";
      bookingError = msg;
      errors.push(msg);
    }

    // ── Driver: Moovex assignment, enriched with iCabbi vehicle details ────
    const driver = await this.resolveDriver(trip, errors);

    // ── Live tracking: poll the iCabbi track-my-taxi link when present ─────
    let tracking: TrackingPollResult | null = null;
    const trackingUrl = reservation.metadata.icabbiTrackingUrl ?? null;
    if (trackingUrl) {
      try {
        tracking = await this.tracking.poll(trackingUrl);
        // Tracking is best-effort live data: its failure is reported inside
        // `tracking` (and surfaced in the tool response) but does not count
        // as a combined-source error that forces human assistance.
      } catch (e) {
        tracking = {
          ok: false,
          status: "error",
          error: asMessage(e),
          retrievedAt: now(),
          dispatchStatus: null,
          state: "unknown",
          etaMinutes: null,
          driverPosition: null,
          vehicle: null,
        };
      }
    }

    // ── Scheduled pickup time (explicitly scheduled, never an estimate) ────
    let scheduledPickupTime: string | null = null;
    let scheduledPickupTimeLocal: string | null = null;
    let scheduledSource: CombinedTripStatus["scheduledPickupTimeSource"] = null;
    let epochSec: number | null = null;
    let timeZone: string | undefined = reservation.timezone ?? trip?.timezone;
    if (trip?.scheduledPickupTime) {
      scheduledPickupTime = trip.scheduledPickupTime;
      scheduledSource = "moovex.trip.date";
      if (trip.scheduledPickupTime && !epochSec) {
        const ms = Date.parse(trip.scheduledPickupTime);
        if (!Number.isNaN(ms)) epochSec = Math.floor(ms / 1000);
      }
      if (!timeZone) timeZone = trip.timezone;
    } else if (reservation.plannedPickupTime) {
      scheduledPickupTime = reservation.plannedPickupTime;
      scheduledSource = "moovex.tripDetails.plannedPickupTime";
      const ms = Date.parse(reservation.plannedPickupTime);
      if (!Number.isNaN(ms)) epochSec = Math.floor(ms / 1000);
    } else if (reservation.scheduledPickupTime) {
      scheduledPickupTime = reservation.scheduledPickupTime;
      scheduledSource = "moovex.reservation.date";
      const ms = Date.parse(reservation.scheduledPickupTime);
      if (!Number.isNaN(ms)) epochSec = Math.floor(ms / 1000);
    }
    if (epochSec != null) {
      scheduledPickupTimeLocal = unixToLocalIso(epochSec, timeZone);
    }

    return {
      reservationId: reservation.id,
      tripId: reservation.tripId ?? trip?.tripId ?? null,
      icabbiRequestId,
      scheduledPickupTime,
      scheduledPickupTimeLocal,
      pickupTimezone: timeZone ?? null,
      reservationStatus: reservation.status ?? trip?.reservations[0]?.status ?? null,
      statusCategory: categorizeTripStatus(
        reservation.status ?? trip?.reservations[0]?.status ?? null,
        tracking,
      ),
      scheduledPickupTimeSource: scheduledSource,
      flight: {
        number: reservation.flightNumber ?? trip?.flightNumber ?? null,
        airline: reservation.airline ?? null,
        scheduledTime: trip?.scheduledFlightTime ?? null,
        actualTime: trip?.actualFlightTime ?? null,
        status: reservation.flightStatus ?? trip?.flightStatus ?? null,
      },
      driver,
      bookingStatus: null, // booking status is only knowable when iCabbi access works
      booking,
      tracking,
      // ETA is live only when iCabbi's tracking API supplies it; never estimated.
      eta: tracking?.ok && tracking.etaMinutes != null ? tracking.etaMinutes : null,
      etaStatus: tracking?.ok && tracking.etaMinutes != null ? "live" : "unavailable",
      etaSource: tracking?.ok && tracking.etaMinutes != null ? "icabbi-track-my-taxi" : null,
      bookingError,
      errors,
      sources: { moovex: moovexStatus, icabbi: icabbiStatus },
      retrievedAt: now(),
    };
  }

  /** Convenience: look up the reservation by id first, then build the status. */
  async getCombinedTripStatusByReservationId(reservationId: number | string): Promise<CombinedTripStatus> {
    const reservation = await this.moovex.getReservationNormalized(reservationId);
    if (!reservation) {
      throw new Error(`Moovex reservation ${reservationId} not found`);
    }
    return this.getCombinedTripStatus(reservation);
  }

  /**
   * Driver resolution. Moovex driver.id === 0 means unassigned/virtual.
   * The iCabbi driver is looked up by the Moovex driver's externalId so the
   * vehicle (make/model/colour/reg) comes from real iCabbi data. Failures are
   * recorded, never masked.
   */
  private async resolveDriver(trip: NormalizedTrip | null, errors: string[]): Promise<CombinedDriverInfo | null> {
    const rawDriverId = trip?.driver?.id;
    const assigned = rawDriverId != null && rawDriverId !== "0" && rawDriverId !== "";
    if (!assigned) {
      return null; // no real driver assigned — report accurately, no fallback
    }

    let moovexDriverName: string | null = trip?.driver?.displayName ?? null;
    let moovexPhone: string | null = null;
    let externalId: string | null = null;
    const sources: Array<"moovex" | "icabbi"> = ["moovex"];

    try {
      const md = await this.moovex.getDriverNormalized(rawDriverId as string);
      moovexDriverName = md.displayName ?? moovexDriverName;
      moovexPhone = md.phone ?? null;
      externalId = md.externalId ?? null;
    } catch (e) {
      errors.push(`moovex driver lookup failed: ${asMessage(e)}`);
    }

    let vehicle: string | null = null;
    let vehicleDetails: CombinedDriverInfo["vehicleDetails"] = null;
    if (externalId) {
      try {
        const icabbiDriver: NormalizedIcabbiDriver = normalizeIcabbiDriver(await this.icabbi.getDriverById(externalId));
        vehicle = icabbiDriver.vehicle?.ref ?? null;
        vehicleDetails = icabbiDriver.vehicle
          ? {
              make: icabbiDriver.vehicle.make,
              model: icabbiDriver.vehicle.model,
              colour: icabbiDriver.vehicle.colour,
              reg: icabbiDriver.vehicle.reg,
            }
          : null;
        sources.push("icabbi");
      } catch (e) {
        errors.push(`icabbi driver lookup failed (id=${externalId}): ${asMessage(e)}`);
      }
    }

    return {
      id: String(rawDriverId),
      name: moovexDriverName,
      phone: moovexPhone,
      vehicle,
      vehicleDetails,
      sources,
    };
  }
}

function asMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
