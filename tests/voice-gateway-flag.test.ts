// Regression tests for the DISPATCH_HANDOFF_CALLER_PASSTHRU flag plumbing in
// the Phase B gateway webhook route.
//
// Root cause fixed here: the deployed Edge runtime delivers toml [env_vars]
// via process.env, not the handler env object. A flag check that reads only
// `env` silently misses the deployed flag and falls back to the fixed caller
// ID. These tests pin the merged process.env + env lookup.
import test from "node:test";
import assert from "node:assert/strict";
import { handleVoiceWebhook } from "../src/voice/routes.ts";

interface StartRecord {
  callControlId: string;
  callerNumber: string | null;
}

function makeEnv(flagInEnv?: string) {
  const starts: StartRecord[] = [];
  const stub = {
    start: async (callControlId: string, _voice: string, callerNumber: string | null) => {
      starts.push({ callControlId, callerNumber });
    },
    notifyEvent: async () => {},
  };
  const env: Record<string, unknown> = {
    DISPATCH_GATEWAY_ENABLED: "true",
    DISPATCH_HANDOFF: { idFromName: () => stub },
    TELNYX_API_KEY: "test-key",
  };
  if (flagInEnv !== undefined) env.DISPATCH_HANDOFF_CALLER_PASSTHRU = flagInEnv;
  return { env: env as never, starts };
}

function webhookBody(callControlId: string, headerValue?: string) {
  const payload: Record<string, unknown> = {
    call_control_id: callControlId,
    call_leg_id: `leg-${callControlId}`,
    call_session_id: `session-${callControlId}`,
    // Gateway calls are identified by the gateway SIP host in `to`.
    to: "dispatch@654global-dispatch.sip.telnyx.com",
    from: "+18505742312",
  };
  if (headerValue !== undefined) {
    payload.custom_headers = [{ name: "X-Caller-Number", value: headerValue }];
  }
  return {
    data: { event_type: "call.initiated", payload },
  };
}

/** Keeps fastPathAnswer off the network; records any REST calls made. */
function stubFetch() {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input));
    return {
      ok: true,
      status: 200,
      text: async () => "{}",
      json: async () => ({}),
    } as unknown as Response;
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("passthrough flag set only via process.env reaches the route (deployed-runtime pattern)", async () => {
  const { env, starts } = makeEnv(); // flag intentionally NOT in env object
  const fetches = stubFetch();
  try {
    process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU = "true";
    const res = await handleVoiceWebhook(
      new Request("http://local/webhooks/voice", {
        method: "POST",
        body: JSON.stringify(webhookBody("cc-process-env", "+15712679074")),
      }),
      env,
    );
    const body = (await res.json()) as { step?: string };
    assert.equal(res.status, 200);
    assert.equal(body.step, "gateway_started");
    assert.equal(starts.length, 1);
    // The actor must receive the sanitized crew number, not null.
    assert.equal(starts[0].callerNumber, "+15712679074");
    assert.equal(starts[0].callControlId, "cc-process-env");
  } finally {
    delete process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU;
    fetches.restore();
  }
});

test("flag absent from both sources → null callerNumber (pre-change behavior)", async () => {
  const { env, starts } = makeEnv();
  const fetches = stubFetch();
  try {
    delete process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU;
    const res = await handleVoiceWebhook(
      new Request("http://local/webhooks/voice", {
        method: "POST",
        body: JSON.stringify(webhookBody("cc-noflag", "+15712679074")),
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].callerNumber, null);
  } finally {
    delete process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU;
    fetches.restore();
  }
});

test("flag explicitly false in env overrides process.env → null callerNumber", async () => {
  const { env, starts } = makeEnv("false");
  const fetches = stubFetch();
  try {
    process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU = "true"; // env object must win
    const res = await handleVoiceWebhook(
      new Request("http://local/webhooks/voice", {
        method: "POST",
        body: JSON.stringify(webhookBody("cc-off", "+15712679074")),
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].callerNumber, null);
  } finally {
    delete process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU;
    fetches.restore();
  }
});

test("flag on but invalid header value → null callerNumber (fixed-ID fallback)", async () => {
  const { env, starts } = makeEnv("true");
  const fetches = stubFetch();
  try {
    const res = await handleVoiceWebhook(
      new Request("http://local/webhooks/voice", {
        method: "POST",
        body: JSON.stringify(webhookBody("cc-invalid", "not-a-number")),
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].callerNumber, null);
  } finally {
    delete process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU;
    fetches.restore();
  }
});

test("flag on with valid header does not trigger any fallback transfer", async () => {
  const { env, starts } = makeEnv("true");
  const fetches = stubFetch();
  try {
    const res = await handleVoiceWebhook(
      new Request("http://local/webhooks/voice", {
        method: "POST",
        body: JSON.stringify(webhookBody("cc-clean", "+1 571 267 9074")),
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(starts.length, 1);
    // Sanitizer strips display formatting; the live header from
    // {{telnyx_end_user_target}} is already E.164.
    assert.equal(starts[0].callerNumber, "+15712679074");
    // Only the fast-path answer REST call fired — no gateway_direct_fallback.
    assert.ok(fetches.calls.every((url) => url.includes("/actions/answer")));
  } finally {
    delete process.env.DISPATCH_HANDOFF_CALLER_PASSTHRU;
    fetches.restore();
  }
});
