// Unit tests for the Edge Function's HTTP surface (Step 1: /health).
// The default export's fetch handler is invoked directly — no HTTP server needed.
import test from "node:test";
import assert from "node:assert/strict";
import app, { SERVICE_NAME } from "../src/index.ts";

function makeRequest(path: string, method = "GET"): Request {
  return new Request(`https://654global-pickup.example.com${path}`, { method });
}

test("GET /health returns ok status and service name", async () => {
  const res = await app.fetch(makeRequest("/health"), {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", service: "654global-pickup" });
});

test("GET /health responds with JSON content type", async () => {
  const res = await app.fetch(makeRequest("/health"), {});
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
});

test("GET / returns 200 with service status (startup probe)", async () => {
  const res = await app.fetch(makeRequest("/"), {});
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string; service: string };
  assert.equal(body.status, "ok");
  assert.equal(body.service, SERVICE_NAME);
});

test("unknown routes return 404 with the service name", async () => {
  const res = await app.fetch(makeRequest("/nope"), {});
  assert.equal(res.status, 404);
  const body = (await res.json()) as { service: string };
  assert.equal(body.service, SERVICE_NAME);
});

test("GET /health is reachable via the default-exported handler only for GET", async () => {
  const res = await app.fetch(makeRequest("/health", "POST"), {});
  assert.equal(res.status, 404);
});
