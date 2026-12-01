// Unit tests for the find_crew_trip tool (Step 4A).
// Fixtures are anonymized shapes of live Moovex responses; used for tests only.
import test from "node:test";
import assert from "node:assert/strict";
import { executeFindCrewTrip } from "../src/tools/find-crew-trip.ts";
import type { ToolRuntime } from "../src/tools/types.ts";
import type { MoovexClient } from "../src/integrations/moovex.ts";

type ListPage = Awaited<ReturnType<MoovexClient["listReservations"]>>;

function reservation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 800001,
    date: 1794612960,
    status: "routed",
    from: { name: "Test Hotel Knoxville" },
    to: { name: "McGhee Tyson Airport (TYS)" },
    tripId: 900001,
    flight: { number: "9E5455", airline: "Delta Air Lines" },
    metadata: { icabbiRequestId: "10463469" },
    tripDetails: { id: 900001, plannedPickupTime: 1794612960 },
    ...overrides,
  };
}

function makeRuntime(pages: ListPage[], opts: { listError?: Error } = {}): ToolRuntime {
  let pageIdx = 0;
  const moovex = {
    listReservations: async () => {
      if (opts.listError) throw opts.listError;
      const page = pages[Math.min(pageIdx, pages.length - 1)];
      pageIdx++;
      return page;
    },
  } as unknown as MoovexClient;
  return {
    moovex,
    icabbi: {} as ToolRuntime["icabbi"],
    tripStatus: {} as ToolRuntime["tripStatus"],
    toolsSecret: "test-secret",
  };
}

const DAY = 1794547200; // 2026-11-12T00:00:00Z (unix sec)

function page(records: Record<string, unknown>[], total?: number, totalPages = 1): ListPage {
  return { records: records as unknown as ListPage["records"], page: 1, limit: records.length || 50, totalResults: total ?? records.length, totalPages };
}

test("single match returns found with reservation and trip ids", async () => {
  const runtime = makeRuntime([page([reservation()])]);
  const res = await executeFindCrewTrip({ flightNumber: "9E5455", pickupDate: "2026-11-12" }, runtime);
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800001");
  assert.equal(body.tripId, "900001");
  assert.equal(body.pickupLocation, "Test Hotel Knoxville");
  assert.equal(body.dropoffLocation, "McGhee Tyson Airport (TYS)");
  assert.equal(body.scheduledPickupTime, "2026-11-13T23:36:00.000Z");
  assert.equal(body.requiresClarification, false);
  assert.equal(body.source, "moovex");
  assert.match(body.retrievedAt as string, /^\d{4}-\d{2}-\d{2}T/);
});

test("multiple matches returns candidates and a clarification question", async () => {
  const records = [
    reservation({ id: 800001, from: { name: "Test Hotel Knoxville" } }),
    reservation({ id: 800002, tripId: 900002, from: { name: "Test Hotel Denver" } }),
    reservation({ id: 800003, tripId: 900003, from: { name: "Test Hotel Denver" } }),
  ];
  const runtime = makeRuntime([page(records, 3)]);
  const res = await executeFindCrewTrip({ flightNumber: "9E5455", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "multiple_matches");
  assert.equal(body.reservationId, null);
  assert.equal(body.requiresClarification, true);
  const candidates = body.candidates as Array<Record<string, unknown>>;
  assert.equal(candidates.length, 3);
  assert.equal(candidates[0].reservationId, "800001");
  const question = body.clarificationQuestion as string;
  assert.match(question, /3 trips for flight 9E5455/);
  assert.match(question, /Knoxville.*Denver/s);
});

test("location narrows multiple matches to one", async () => {
  const records = [
    reservation({ id: 800001, from: { name: "Test Hotel Knoxville" } }),
    reservation({ id: 800002, tripId: 900002, from: { name: "Test Hotel Denver" } }),
  ];
  const runtime = makeRuntime([page(records, 2)]);
  const res = await executeFindCrewTrip({ flightNumber: "9E5455", pickupDate: "2026-11-12", location: "denver" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800002");
});

test("location that matches nothing leaves zero candidates", async () => {
  const runtime = makeRuntime([page([reservation()])]);
  const res = await executeFindCrewTrip({ flightNumber: "9E5455", pickupDate: "2026-11-12", location: "Nowhere" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "not_found");
});

test("no matching reservations returns not_found without fabricated fields", async () => {
  const runtime = makeRuntime([page([], 0)]);
  const res = await executeFindCrewTrip({ flightNumber: "AA0001", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "not_found");
  assert.equal(body.reservationId, null);
  assert.equal(body.pickupLocation, null);
  assert.equal(body.requiresClarification, false);
});

test("missing flightNumber is rejected as invalid_params", async () => {
  const runtime = makeRuntime([page([])]);
  const res = await executeFindCrewTrip({}, runtime);
  assert.equal(res.httpStatus, 400);
  const body = res.body as Record<string, unknown>;
  const err = body.error as Record<string, unknown>;
  assert.equal(err.code, "invalid_params");
});

test("invalid pickupDate format is rejected", async () => {
  const runtime = makeRuntime([page([])]);
  const res = await executeFindCrewTrip({ flightNumber: "AA1727", pickupDate: "12/31/2026" }, runtime);
  assert.equal(res.httpStatus, 400);
});

test("invalid pickupType is rejected", async () => {
  const runtime = makeRuntime([page([])]);
  const res = await executeFindCrewTrip({ flightNumber: "AA1727", pickupType: "lobby" }, runtime);
  assert.equal(res.httpStatus, 400);
});

test("digits-only flightNumber is rejected: a guessed number must never trigger a search", async () => {
  // Regression (Step 6): an assistant once "searched" AA2551 the caller never
  // gave — the tool must refuse any flight number without an airline code.
  const runtime = makeRuntime([page([])]);
  const res = await executeFindCrewTrip({ flightNumber: "2551" }, runtime);
  assert.equal(res.httpStatus, 400);
  const body = res.body as Record<string, unknown>;
  const err = body.error as Record<string, unknown>;
  assert.equal(err.code, "invalid_params");
  assert.match(String(err.message), /airline code/i);
});

test("digits-only flightNumber rejection does not affect airline-prefixed numbers", async () => {
  const runtime = makeRuntime([page([reservation({ flight: { number: "AA2551" } })])]);
  const res = await executeFindCrewTrip({ flightNumber: "AA2551" }, runtime);
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.notEqual(body.status, "error");
});

test("upstream Moovex errors surface as status error, never fake success", async () => {
  const runtime = makeRuntime([page([])], { listError: new Error("gateway 504") });
  const res = await executeFindCrewTrip({ flightNumber: "9E5455" }, runtime);
  assert.equal(res.httpStatus, 502);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "error");
  const err = body.error as Record<string, unknown>;
  assert.equal(err.code, "upstream_error");
  assert.match(err.message as string, /gateway 504/);
});

test("flight number is normalized (case and spaces)", async () => {
  const runtime = makeRuntime([page([reservation({ flight: { number: "9E5455" } })])]);
  const res = await executeFindCrewTrip({ flightNumber: " 9e5455 " }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.flightNumber, "9E5455");
});

test("explicit pickupDate constrains the search window to that day", async () => {
  const calls: Array<Record<string, unknown> | undefined> = [];
  const runtime: ToolRuntime = {
    moovex: {
      listReservations: async (params?: Record<string, unknown>) => {
        calls.push(params);
        return page([], 0);
      },
    } as unknown as MoovexClient,
    icabbi: {} as ToolRuntime["icabbi"],
    tripStatus: {} as ToolRuntime["tripStatus"],
  };
  await executeFindCrewTrip({ flightNumber: "9E5455", pickupDate: "2026-11-12" }, runtime);
  // The primary (spoken-code) search uses the day window; an airline-alias
  // retry (9E→DL per the guide) may follow when nothing matches.
  const params = calls[0] as Record<string, unknown>;
  // 2026-11-12T00:00:00Z → 1794441600; end of day → 1794527999
  assert.equal(params.fromDate, "1794441600");
  assert.equal(params.toDate, "1794527999");
  assert.equal(params.flightNumber, "9E5455");
});

test("without pickupDate the window defaults to today ±1 day and is reported", async () => {
  const runtime = makeRuntime([page([], 0)]);
  const res = await executeFindCrewTrip({ flightNumber: "9E5455" }, runtime);
  const body = res.body as Record<string, unknown>;
  const window = body.dateWindow as { from: string; to: string };
  assert.match(window.from, /^\d{4}-\d{2}-\d{2}T00:00:00/);
  const fromMs = Date.parse(window.from);
  const toMs = Date.parse(window.to);
  const days = (toMs - fromMs) / 86_400_000;
  assert.ok(days >= 2.9 && days <= 3.1, "3-day default window");
});

test("pagination is followed only as needed (stops after last page)", async () => {
  const pages = [
    page(Array.from({ length: 50 }, (_, i) => reservation({ id: 700000 + i, tripId: 600000 + i })), 51, 2),
    page([reservation({ id: 700999, tripId: 600999 })], 51, 2),
  ];
  let calls = 0;
  const runtime: ToolRuntime = {
    moovex: {
      listReservations: async () => {
        calls++;
        return pages[calls - 1];
      },
    } as unknown as MoovexClient,
    icabbi: {} as ToolRuntime["icabbi"],
    tripStatus: {} as ToolRuntime["tripStatus"],
  };
  const res = await executeFindCrewTrip({ flightNumber: "9E5455", pickupDate: "2026-11-12" }, runtime);
  assert.equal(calls, 2, "two pages fetched, then stopped");
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "multiple_matches");
  assert.equal((body.candidates as unknown[]).length, 51);
});

// ── Timezone + status regressions (live data, 2026-11-13) ───────────────────
// Moovex returns unix seconds plus an IANA timezone. Live AA2551 reservations
// carry timezone "America/Chicago" with date 1794564600 = 10:10:00Z, which is
// 04:10 local (CST). The agent must speak 4:10 AM, never "10:10".

test("candidates expose local pickup time, timezone, and Moovex status; canceled trips are not offered", async () => {
  const records = [
    reservation({
      id: 1168583,
      status: "canceled",
      timezone: "America/Chicago",
      date: 1794564600,
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
    reservation({
      id: 1169000,
      status: "routed",
      timezone: "America/Chicago",
      date: 1794564600,
      tripId: 1163311,
      tripDetails: { id: 1163311, plannedPickupTime: 1794564600 },
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
    reservation({
      id: 1154389,
      status: "routed",
      timezone: "America/Chicago",
      date: 1794651000,
      tripId: 1165493,
      tripDetails: { id: 1165493, plannedPickupTime: 1794651000 },
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
  ];
  const res = await executeFindCrewTrip({ flightNumber: "AA2551" }, makeRuntime([page(records, 3)]));
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "multiple_matches");
  const candidates = body.candidates as Array<Record<string, unknown>>;
  assert.equal(candidates.length, 2, `canceled must not be offered as an option: ${JSON.stringify(candidates)}`);
  const byId = new Map(candidates.map((c) => [c.reservationId as string, c]));
  assert.equal(byId.get("1169000")?.reservationStatus, "routed");
  assert.equal(byId.get("1154389")?.reservationStatus, "routed");
  assert.equal(byId.get("1154389")?.pickupTimezone, "America/Chicago");
  assert.equal(byId.get("1154389")?.scheduledPickupTime, "2026-11-14T10:10:00.000Z");
  assert.equal(byId.get("1154389")?.scheduledPickupTimeLocal, "2026-11-14T04:10:00-06:00");
  assert.equal(byId.get("1169000")?.scheduledPickupTimeLocal, "2026-11-13T04:10:00-06:00");
});

test("when only one trip is still bookable, it is resolved without clarification", async () => {
  const records = [
    reservation({
      id: 1168583,
      status: "canceled",
      timezone: "America/Chicago",
      date: 1794564600,
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
    reservation({
      id: 1154362,
      status: "dropped",
      timezone: "America/Chicago",
      date: 1794564600,
      tripId: 1163311,
      tripDetails: { id: 1163311, plannedPickupTime: 1794564600 },
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
    reservation({
      id: 1154389,
      status: "routed",
      timezone: "America/Chicago",
      date: 1794651000,
      tripId: 1165493,
      tripDetails: { id: 1165493, plannedPickupTime: 1794651000 },
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
  ];
  const res = await executeFindCrewTrip({ flightNumber: "AA2551" }, makeRuntime([page(records, 3)]));
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found", `the only live trip should be resolved: ${JSON.stringify(body)}`);
  assert.equal(body.reservationId, "1154389");
  assert.equal(body.reservationStatus, "routed");
  assert.equal(body.scheduledPickupTimeLocal, "2026-11-14T04:10:00-06:00");
  assert.equal(body.requiresClarification, false);
});

test("clarification speaks local dates/times and never offers the same hotel twice", async () => {
  const records = [
    reservation({
      id: 1154362,
      status: "routed",
      timezone: "America/Chicago",
      date: 1794564600,
      tripId: 1163311,
      tripDetails: { id: 1163311, plannedPickupTime: 1794564600 },
      from: { name: "Jw houston hotel" },
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
    reservation({
      id: 1154389,
      status: "routed",
      timezone: "America/Chicago",
      date: 1794651000,
      tripId: 1165493,
      tripDetails: { id: 1165493, plannedPickupTime: 1794651000 },
      from: { name: "JW Houston Hotel" },
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
  ];
  const res = await executeFindCrewTrip({ flightNumber: "AA2551" }, makeRuntime([page(records, 2)]));
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "multiple_matches");
  const q = body.clarificationQuestion as string;
  assert.ok(
    !/Houston Hotel and Jw houston hotel/i.test(q),
    `case-only location differences must not be offered as distinct hotels: ${q}`,
  );
  assert.match(q, /11\/13 04:10/, `local date+time spoken, not UTC: ${q}`);
  assert.match(q, /11\/14 04:10/, `second local option: ${q}`);
  assert.ok(!/UTC/i.test(q), `question must never say UTC: ${q}`);
});

test("all-canceled search says so instead of offering options", async () => {
  const records = [
    reservation({
      id: 1168583,
      status: "canceled",
      timezone: "America/Chicago",
      date: 1794564600,
      flight: { number: "AA2551", airline: "American Airlines" },
    }),
  ];
  const res = await executeFindCrewTrip({ flightNumber: "AA2551" }, makeRuntime([page(records, 1)]));
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationStatus, "canceled");
  // single-match path: no clarification needed, status is surfaced honestly
  assert.equal(body.requiresClarification, false);
  assert.equal(body.scheduledPickupTimeLocal, "2026-11-13T04:10:00-06:00");
});

test("single match surfaces local time and status at the top level", async () => {
  const records = [
    reservation({
      id: 900005,
      status: "routed",
      timezone: "America/Chicago",
      date: 1794651000,
      tripId: 900001,
      flight: { number: "9E5455", airline: "Delta Air Lines" },
    }),
  ];
  const res = await executeFindCrewTrip({ flightNumber: "9E5455" }, makeRuntime([page(records, 1)]));
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationStatus, "routed");
  assert.equal(body.pickupTimezone, "America/Chicago");
  assert.equal(body.scheduledPickupTimeLocal, "2026-11-14T04:10:00-06:00");
});

// ── Airline-code aliases (guide v2 §1) ───────────────────────────────────────

import { executeFindCrewTrip as runFind } from "../src/tools/find-crew-trip.ts";

function aliasRuntime(recordsByNumber: Record<string, Record<string, unknown>[]>): ToolRuntime {
  const calls: string[] = [];
  const moovex = {
    listReservations: async (params?: Record<string, unknown>) => {
      const num = String(params?.flightNumber ?? "");
      calls.push(num);
      const records = recordsByNumber[num] ?? [];
      return page(records, records.length);
    },
  } as unknown as MoovexClient;
  return { moovex, icabbi: {} as ToolRuntime["icabbi"], tripStatus: {} as ToolRuntime["tripStatus"] };
}

test("HA flights track under AS: the alias retry finds the reservation (guide v2)", async () => {
  const runtime = aliasRuntime({
    AS906: [reservation({ id: 800010, flight: { number: "AS906", airline: "Hawaiian Airlines" } })],
  });
  const res = await runFind({ flightNumber: "HA906", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800010");
  assert.deepEqual(body.airlineAlias, { requested: "HA906", used: "AS906" });
  // The spoken code is preserved as what the caller said.
  assert.equal(body.flightNumber, "HA906");
});

test("TE can mean AA: the alias retry resolves it", async () => {
  const runtime = aliasRuntime({
    AA1234: [reservation({ id: 800011, flight: { number: "AA1234", airline: "American Airlines" } })],
  });
  const res = await runFind({ flightNumber: "TE1234", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.deepEqual(body.airlineAlias, { requested: "TE1234", used: "AA1234" });
});

test("9E can mean DL: the alias retry resolves it", async () => {
  const runtime = aliasRuntime({
    DL5455: [reservation({ id: 800012, flight: { number: "DL5455", airline: "Delta Air Lines" } })],
  });
  const res = await runFind({ flightNumber: "9E5455", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.deepEqual(body.airlineAlias, { requested: "9E5455", used: "DL5455" });
});

test("no alias retry when the spoken code already matches", async () => {
  const runtime = aliasRuntime({
    AA2551: [reservation({ id: 800013, flight: { number: "AA2551" } })],
  });
  const res = await runFind({ flightNumber: "AA2551", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.airlineAlias, null);
});

test("alias has no match either: not_found is reported, never fabricated", async () => {
  const runtime = aliasRuntime({});
  const res = await runFind({ flightNumber: "HA906", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "not_found");
  assert.equal(body.airlineAlias, null);
});

// ── Status categories (guide v2 §8) ─────────────────────────────────────────

test("statusCategory translates raw statuses: routed/new → on_file, canceled → canceled", async () => {
  const routed = makeRuntime([page([reservation({ flight: { number: "AA2551" }, status: "routed" })])]);
  const routedBody = (await runFind({ flightNumber: "AA2551", pickupDate: "2026-11-12" }, routed)).body as Record<string, unknown>;
  assert.equal(routedBody.statusCategory, "on_file");

  const canceled = makeRuntime([page([reservation({ flight: { number: "AA2551" }, status: "canceled" })])]);
  const canceledBody = (await runFind({ flightNumber: "AA2551", pickupDate: "2026-11-12" }, canceled)).body as Record<string, unknown>;
  assert.equal(canceledBody.statusCategory, "canceled");
});

test("candidates expose their own statusCategory", async () => {
  const records = [
    reservation({ flight: { number: "AA2551" }, id: 800001, status: "routed" }),
    reservation({ flight: { number: "AA2551" }, id: 800002, tripId: 900002, status: "new" }),
  ];
  const runtime = makeRuntime([page(records, 2)]);
  const res = await runFind({ flightNumber: "AA2551", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "multiple_matches");
  const candidates = body.candidates as Array<Record<string, unknown>>;
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].statusCategory, "on_file");
  assert.equal(candidates[1].statusCategory, "on_file");
});

// ── Leading-zero flight-number variants (first phone test: spoken "AA525" ────
//    must find Moovex-stored "AA0525") ─────────────────────────────────────────

interface ParamRuntime extends ToolRuntime {
  calls: string[];
}

function makeParamRuntime(byFlight: Record<string, Record<string, unknown>[]>): ParamRuntime {
  const calls: string[] = [];
  const runtime: ToolRuntime = {
    moovex: {
      listReservations: async (params?: Record<string, unknown>) => {
        const fn = String(params?.flightNumber ?? "");
        calls.push(fn);
        const records = byFlight[fn] ?? [];
        return page(records, records.length);
      },
    } as unknown as MoovexClient,
    icabbi: {} as ToolRuntime["icabbi"],
    tripStatus: {} as ToolRuntime["tripStatus"],
  };
  (runtime as ParamRuntime).calls = calls;
  return runtime as ParamRuntime;
}

test("spoken AA525 resolves stored AA0525 via the zero-pad fallback", async () => {
  const runtime = makeParamRuntime({
    AA525: [],
    TE525: [],
    AA0525: [reservation({ flight: { number: "AA0525" } })],
  });
  const res = await executeFindCrewTrip({ flightNumber: "AA525", pickupDate: "2026-11-12" }, runtime);
  assert.equal(res.httpStatus, 200);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800001");
  assert.equal(body.tripId, "900001");
  assert.equal(body.flightNumber, "AA525");
  assert.equal(body.flightNumberMatched, "AA0525");
  assert.equal(body.airlineAlias, null);
  // Zero-pad runs only after the exact form finds nothing. (AA has no alias;
  // AA is the canonical code.)
  assert.deepEqual(runtime.calls, ["AA525", "AA0525"]);
});

test("exact stored match takes precedence — zero-pad is never tried first", async () => {
  const runtime = makeParamRuntime({
    AA0525: [reservation({ flight: { number: "AA0525" } })],
    AA525: [reservation({ flight: { number: "AA525" }, id: 800002, tripId: 900002 })],
  });
  const res = await executeFindCrewTrip({ flightNumber: "AA0525", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800001");
  assert.equal(body.flightNumberMatched, null);
  // The variant search must never run when the exact form matched.
  assert.deepEqual(runtime.calls, ["AA0525"]);
});

test("an ambiguous zero-padded match requires clarification — never a guess", async () => {
  const runtime = makeParamRuntime({
    AA525: [],
    TE525: [],
    AA0525: [
      reservation({ flight: { number: "AA0525" } }),
      reservation({ flight: { number: "AA0525" }, id: 800002, tripId: 900002, from: { name: "Test Hotel Denver" } }),
    ],
  });
  const res = await executeFindCrewTrip({ flightNumber: "AA525", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "multiple_matches");
  assert.equal(body.requiresClarification, true);
  assert.equal(body.reservationId, null);
  assert.equal(body.tripId, null);
  assert.equal(body.flightNumberMatched, "AA0525");
  const candidates = body.candidates as Array<Record<string, unknown>>;
  assert.equal(candidates.length, 2);
  assert.match(body.clarificationQuestion as string, /AA525/);
});

test("caller's zero-padded AA0525 finds a stored unpadded AA525 (strip variant)", async () => {
  const runtime = makeParamRuntime({
    AA0525: [],
    AA525: [reservation({ flight: { number: "AA525" } })],
  });
  const res = await executeFindCrewTrip({ flightNumber: "AA0525", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800001");
  assert.equal(body.flightNumberMatched, "AA525");
});

test("airline alias plus zero-pad still resolves (TE525 → AA0525)", async () => {
  const runtime = makeParamRuntime({
    TE525: [],
    AA525: [],
    AA0525: [reservation({ flight: { number: "AA0525" } })],
  });
  const res = await executeFindCrewTrip({ flightNumber: "TE525", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "found");
  assert.equal(body.reservationId, "800001");
  assert.equal(body.airlineAlias && (body.airlineAlias as Record<string, unknown>).used, "AA525");
  assert.equal(body.flightNumberMatched, "AA0525");
});

test("a flight number that matches nothing under any variant stays not_found", async () => {
  const runtime = makeParamRuntime({ AA525: [], TE525: [], AA0525: [] });
  const res = await executeFindCrewTrip({ flightNumber: "AA525", pickupDate: "2026-11-12" }, runtime);
  const body = res.body as Record<string, unknown>;
  assert.equal(body.status, "not_found");
  assert.equal(body.flightNumberMatched, null);
});
