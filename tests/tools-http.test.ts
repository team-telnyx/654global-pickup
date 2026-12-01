// HTTP endpoint tests for the tool layer (Step 4A): auth, validation, JSON
// envelopes, status codes, and preservation of the Step 1 health endpoints.
import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.ts";
import type { ToolRuntime } from "../src/tools/types.ts";
import { handleToolRequest } from "../src/tools/router.ts";
import { TripStatusService } from "../src/services/trip-status.ts";
import type { MoovexClient } from "../src/integrations/moovex.ts";
import type { IcabbiClient } from "../src/integrations/icabbi.ts";

const SECRET = "test-tool-secret";

function authorizedFetchEnv(withSecret = true): Record<string, unknown> {
  return withSecret
    ? { TOOLS_AUTH_SECRET: SECRET, MOOVEX_CLIENT_ID: "unused", MOOVEX_CLIENT_SECRET: "unused", ICABBI_APP_KEY: "unused", ICABBI_SECRET_KEY: "unused" }
    : {};
}

function post(path: string, body: unknown, headers: Record<string, string> = {}, env: Record<string, unknown> = authorizedFetchEnv()): Promise<Response> {
  return app.fetch(
    new Request(`https://654global-pickup.example.com${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env,
  );
}

function bearer(): Record<string, string> {
  return { authorization: `Bearer ${SECRET}` };
}

// ── Health and root remain open (Step 1 contract) ─────────────────────────────

test("GET /health still returns 200 without authentication", async () => {
  const res = await app.fetch(new Request("https://x.example.com/health"), {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", service: "654global-pickup" });
});

test("GET / still returns 200 without authentication", async () => {
  const res = await app.fetch(new Request("https://x.example.com/"), {});
  assert.equal(res.status, 200);
});

// ── Authentication ─────────────────────────────────────────────────────────────

test("tool request without a bearer token is rejected with 401", async () => {
  const res = await post("/tools/get-pickup-instructions", { airportCode: "TYS" });
  assert.equal(res.status, 401);
  const body = (await res.json()) as { error: { code: string } };
  assert.equal(body.error.code, "unauthorized");
});

test("tool request with a wrong bearer token is rejected with 401", async () => {
  const res = await post("/tools/get-pickup-instructions", { airportCode: "TYS" }, { authorization: "Bearer nope" });
  assert.equal(res.status, 401);
});

test("tool request with the correct bearer token passes authentication", async () => {
  const res = await post("/tools/get-pickup-instructions", { airportCode: "TYS" }, bearer());
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.tool, "get_pickup_instructions");
  assert.equal(body.status, "active");
  assert.equal(body.airportCode, "TYS");
});

test("fail closed: with no secret configured every tool request is rejected", async () => {
  const res = await post("/tools/get-pickup-instructions", { airportCode: "TYS" }, bearer(), {});
  assert.equal(res.status, 401);
});

// ── Method, path, and body validation ──────────────────────────────────────────

test("GET on a tool path is rejected with 405", async () => {
  const res = await app.fetch(new Request("https://x.example.com/tools/get-pickup-instructions", { headers: { authorization: `Bearer ${SECRET}` } }), authorizedFetchEnv());
  assert.equal(res.status, 405);
  const body = (await res.json()) as { error: { code: string } };
  assert.equal(body.error.code, "method_not_allowed");
});

test("unknown tool path returns 404 with a not_found error code", async () => {
  const res = await post("/tools/not-a-tool", {}, bearer());
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: { code: string } };
  assert.equal(body.error.code, "not_found");
});

test("malformed JSON body returns 400 invalid_json", async () => {
  const res = await app.fetch(
    new Request("https://x.example.com/tools/get-pickup-instructions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: "{not json",
    }),
    authorizedFetchEnv(),
  );
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: { code: string } };
  assert.equal(body.error.code, "invalid_json");
});

test("missing required parameters return 400 invalid_params with a helpful message", async () => {
  const noFlight = await post("/tools/find-crew-trip", {}, bearer());
  assert.equal(noFlight.status, 400);
  const body = (await noFlight.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "invalid_params");
  assert.match(body.error.message, /flightNumber/);

  const noId = await post("/tools/get-trip-status", {}, bearer());
  assert.equal(noId.status, 400);
  const body2 = (await noId.json()) as { error: { code: string; message: string } };
  assert.match(body2.error.message, /reservationId or tripId/);
});

// ── Success envelopes (via the router with an injected runtime) ────────────────

function stubRuntime(secret = SECRET): ToolRuntime {
  const moovex = {
    getReservationNormalized: async () => null,
    getTripNormalized: async () => null,
  } as unknown as MoovexClient;
  const icabbi = {} as unknown as IcabbiClient;
  return { moovex, icabbi, tripStatus: new TripStatusService(moovex, icabbi), toolsSecret: secret };
}

function toolRequest(path: string, body: unknown): Request {
  return new Request(`https://x.example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(body),
  });
}

test("unauthorized requests never reach the tool handler", async () => {
  const res = await handleToolRequest(toolRequest("/tools/get-pickup-instructions", { airportCode: "TYS" }), "get_pickup_instructions", { ...stubRuntime(), toolsSecret: undefined });
  assert.equal(res.status, 401);
});

test("authorized requests receive flat, tool-tagged JSON envelopes", async () => {
  const res = await handleToolRequest(toolRequest("/tools/get-pickup-instructions", { airportCode: "CLT", airline: "Etihad" }), "get_pickup_instructions", stubRuntime());
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.tool, "get_pickup_instructions");
  assert.equal(body.status, "active");
  assert.equal(body.waitingTimeMinutes, 60);
  assert.match(body.source as string, /Airport Crew Pickup Guide/);
});

test("unknown resource (reservation not found) is a 200 structured not_found", async () => {
  const res = await handleToolRequest(toolRequest("/tools/get-trip-status", { reservationId: "424242" }), "get_trip_status", stubRuntime());
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.status, "not_found");
  assert.equal(body.tool, "get_trip_status");
});

test("response content type is application/json on all tool responses", async () => {
  const res = await post("/tools/get-pickup-instructions", { airportCode: "TYS" }, bearer());
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
});
