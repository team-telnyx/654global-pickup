# Deployment Troubleshooting — 654Global Pickup Edge Function

## Canonical deployment (adopted 2026-11-12)

- **Active function:** `pickup-source-probe`
- **Function ID:** `1aa59e3b-657b-41ab-8896-c838cc84e205`
- **Public URL:** `https://pickup-source-probe-1aa59e3b-6.telnyxcompute.com`
- `telnyx.toml` in this repository targets this function, so every future
  `telnyx-edge ship` from this directory deploys to it.
- Secrets (account-scoped, added via `telnyx-edge secrets add`): `MOOVEX_CLIENT_ID`,
  `MOOVEX_CLIENT_SECRET`, `ICABBI_APP_KEY`, `ICABBI_SECRET_KEY`, `TOOLS_AUTH_SECRET`,
  bound via `[[secrets]]` blocks and resolved at runtime through the edge-runtime
  `env.SECRETS` accessor (see `src/tools/secrets.ts`).

## Defective original function (do NOT ship to it; kept for diagnostics)

- **Function:** `654global-pickup` — ID `0a464265-4fed-426e-ad5a-a6476d5aac0c`
- **Created:** 2026-11-12 17:05 UTC — **invoke URL returns 404; it has never served traffic**
- **Status:** terminal `deploy_failed`

### Revision history (all `build_ok` → `deploy_failed`, platform REASON empty)

| Revision | Shipped (UTC) | Build ok (UTC) | Outcome |
|---|---|---|---|
| `06b40e8cde56` | 2026-11-12 17:06:03 | 17:10:39 | deploy_failed, no reason |
| `bf2f03631997` | 2026-11-12 17:57:20 | 17:59:51 | deploy_failed, no reason |
| `9878c6daaf8a` | 2026-11-12 18:47:51 | 18:50:30 | deploy_failed, no reason |
| `a1adf72c3bdd` | 2026-11-12 20:55:31 | 20:58:06 | stuck `pending`/`deploying` ~43 min, then deploy_failed ~21:41 |

### Recovery attempted and result

- `telnyx-edge reset-func 654global-pickup` at 20:55 UTC — returned to `created`.
- Single uninterrupted re-ship afterward — same failure mode (stuck `pending`, then
  `deploy_failed`, empty REASON).
- `telnyx-edge ship status 654global-pickup` reports only "latest build succeeded"
  (deploy failures carried no diagnostic).

### Evidence the defect is platform-side, not application-side

Same account, same CLI (v0.5.15), same day:

1. `opstrax-connector` — 3 successful ships (2m34s–2m58s deploys).
2. `pickup-min-probe` (`667f5189-…`) — official scaffold, deployed and served 200.
3. `pickup-source-probe` (`1aa59e3b-…`) — **identical 68,597-byte bundle built from this
   repository's source**, identical manifest shape and secrets, deployed in 3m20s and
   serving `/health` plus all three authenticated tools with live Moovex/iCabbi data.

Escalation prepared for the Telnyx Edge Compute team with the revision IDs above.

### Incident-runtime notes (CLIs/runtime)

- Secrets in `telnyx.toml` Mode-A (function runtime) functions are read via
  `env.SECRETS.get("<binding>")` from `@telnyx/edge-runtime` — NOT via the
  `fetch(req, env)` parameter and NOT via `process.env` (both are empty for secrets in
  deployed containers). `src/tools/secrets.ts` implements the layered lookup with
  fail-closed semantics.
- The CLI can reject a `default { fetch }` entry in `func.toml` projects ("the container
  would export the object, exit immediately, and the deploy would time out") — the
  Mode-A entry requires a `telnyx.toml` project.
- A missing `package-lock.json` blocks ship ("dependencies but no package-lock.json");
  `npm install` before shipping.

## VOICE_AGENT probe failure (`getDebugState` → 500 `method_failed`)

Investigated 2026-11-19 (Step 5B Phase B).

- Symptom: on several fresh isolates (01:59:49, 02:16:27, 02:35:04 UTC),
  the one-time backend probe `VOICE_AGENT.idFromName("__probe__").getDebugState()`
  returned 500 `{"error":"method_failed",...}` from the actor service, which
  latched that isolate onto the inline KV voice agent (message logged as
  `[voice] actor backend unavailable`).
- Direct retest after the 02:31 deploy (`/debug/voice/call?call_control_id=v3:probe-fake-N`
  ×3): all 200 with correct per-actor state — the actor service was healthy
  seconds later. The failures are transient, not a code defect.
- Timing pattern: every observed failure was within ~3 minutes of a revision
  deploy, suggesting a rollout window where actor invocations briefly fail
  (revision rollout / cold actor instance), after which they recover.
- Consequences:
  - Calls still work: the inline KV fallback served the call fine (02:16:28
    `greeting_issued ms=172 ok=true`).
  - Gap to know about: inline mode schedules silence checks with in-isolate
    `setTimeout` (rebuilt-on-fire), NOT durable alarms. If the isolate dies
    before the timer fires, the final silence hangup is missed (the call
    would simply stay open until the caller hangs up). Repairs itself on the
    next isolate, which probes the actor backend again.
  - The Option C DTMF scheduler is unaffected: it is a separate actor
    (IvrDtmfScheduler) armed via the /tools/ivr-arm route and driven by
    durable alarms — proven live in the Option C test.
  - The Phase B gateway actor (DispatchHandoff) likewise runs on its own
    actor binding with durable alarms; the probe failure does not apply to
    it, and its deadline fallback (transfer to the plain IVR) bounds any
    actor-platform hiccup.
