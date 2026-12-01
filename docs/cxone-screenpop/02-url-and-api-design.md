# 2. URL and API Design (Proposal — Illustrative Only)

> ⚠️ **All hostnames, paths, and payloads in this document are illustrative proposals.** `dispatch.654global.example` is a placeholder (the reserved `.example` TLD is not routable); the production host will be a **654Global-owned subdomain [Approved]** pointing at the hosted service — nothing is deployed, hosted, or reachable yet. This document exists so RingCentral Planning & Professional Services and 654Global can review the exact shape of the integration before any build begins.

**Revision 2 (2026-11-24):** matching now uses four signals (transfer DNIS + original caller ANI + contact timestamp + CXone Contact ID), fail-closed; the worked example reflects the dedicated dispatch number (no DTMF in the primary path).

---

## 2.1 Proposed URL surface

| # | Endpoint | Caller | Purpose |
|---|---|---|---|
| A | `POST https://dispatch.654global.example/api/v1/pop/token` | CXone Studio only | Match the inbound dispatch call to its AI session (DNIS + ANI + timestamp + Contact ID) and mint a one-time, short-lived opaque page token |
| B | `GET https://dispatch.654global.example/p/{token}` | Dispatcher browser (MAX) | Render the dispatcher context page (the mockup) |
| C | `POST`/`PATCH https://dispatch.654global.example/api/v1/context/sessions` | Gateway actor only (internal) | Publish the correlation record + AI context snapshot |

Design properties common to all three:

- **No personal data in URLs.** The only URL parameter anywhere is the opaque token in B. ANI, DNIS, flight numbers, reservation IDs, and names never appear in a query string, path, or referrer header.
- **Opaque tokens**: 32 cryptographically random bytes, base64url-encoded (`~43` chars, ≥ 256-bit collision space). Not derivable from any caller or trip attribute.
- **Single control plane**: Studio performs one authenticated POST (A) and receives a ready-to-open URL. All matching, authorization, and expiry logic lives on the Telnyx side.
- **Network access control**: endpoint A accepts only NICE/Studio egress IPs plus its bearer credential; endpoint B accepts only dispatcher egress IPs (see 03 §3.4a) plus the token; endpoint C accepts only the gateway function.

---

## 2.2 Endpoint A — CXone Studio → token mint (the only CXone-side call)

### Request

```http
POST /api/v1/pop/token HTTP/1.1
Host: dispatch.654global.example
Authorization: Bearer •••credential•••     ← from CXone Integration Hub (preferred)
Content-Type: application/json
```

```json
{
  "dnis": "+18555550100",
  "ani": "+17025550142",
  "contactCreatedAt": "2026-11-24T19:02:38Z",
  "contactId": "1742830-3",
  "skill": "654LiveDispatch",
  "requestedBy": "cxone-studio"
}
```

> `+18555550100` is a **fictional placeholder** for the future dedicated dispatch number; 654Global will supply the real value. All other values are fictional too.

Field notes (all inputs are what Studio already has at routing time):

| Field | Source | Required |
|---|---|---|
| `dnis` | Studio pre-defined `e164DNIS` — must equal the dedicated dispatch number; enforced both by script placement (dedicated point of contact) and server-side | yes |
| `ani` | Studio pre-defined `e164ANI` | yes |
| `contactCreatedAt` | contact start timestamp (variable name/format to be confirmed — see Q2; Josh is pulling actual values from CXone Contact History) | yes |
| `contactId` | Studio `contactid` — recorded for audit and used to bind the token | yes |
| `skill` | `__SkillName` — server enforces the pop is only ever issued for the dispatch skill | yes |

### Matching logic (server-side, fail-closed)

The correlation record progresses through states (`dialing` → `navigating` → `bridged`/`fallback`, published at dial acceptance and RC-leg answer — see doc 01 §1.4.1). Matching requires **all four** signals to agree:

1. **DNIS:** record's `transferDnis == dnis` (the mint's DNIS must equal the dedicated dispatch number) — plus the record's `transferPath == "dedicated"`.
2. **ANI:** record's `callerNumber == ani`.
3. **Timestamp:** the record's time anchor (`rcAnsweredAt` when present, otherwise `dialedAt` with a forward-looking window) inside ±180 s of `contactCreatedAt`.
4. **Contact ID:** recorded at mint for audit; binds the token to this contact.
   Also: record created within the last 24 h, **not yet consumed**, and — for reporting clarity — `transferPath == "dedicated"` only (fallback records never mint from the dedicated DNIS by definition, since a fallback call arrives with the main-line DNIS and never reaches this script).

2. Exactly one match on all signals → mint token. Zero matches → `404`. More than one → `409 ambiguous` (never guess). Wrong DNIS (contact not from the dedicated line) → `403` treated as suppression.
3. The token is bound to that single correlation record and to `contactId`; the record is marked `popped` at first successful page load.

### Responses

**200 — unique match**

```json
{
  "match": "unique",
  "url": "https://dispatch.654global.example/p/kQ7xR2mNp8vT4wYzB6cD1fH5jL9sA0eG_uZ3Xq2Mn7Ko",
  "expiresAt": "2026-11-24T19:17:38Z",
  "recordRef": "ctx_01J9F4A7Q2",
  "contextVersion": 1
}
```

Studio uses `url` verbatim in POPURL. It contains no PII.

**404 — no match** (also returned when the record expired or was already consumed)

```json
{ "match": "none", "reason": "no_unexpired_matching_record" }
```

**409 — ambiguous** (two live records for the same ANI inside the window)

```json
{ "match": "ambiguous", "reason": "multiple_candidates_same_ani_window" }
```

**403 — DNIS mismatch** (contact did not arrive on the dedicated dispatch line)

```json
{ "match": "wrong_dnis", "reason": "dnis_not_dedicated_dispatch_number" }
```

**401 / 429** — bad credential / rate limited. All non-2xx responses: Studio takes the suppression branch and routes normally (no pop), exactly like today's behavior.

### Studio-side handling

`Success` → read `url` → `POPURL`.
`Error` (4xx/5xx) and all other branches → clear pop URL → proceed to `REQAGENT`. The dispatcher experience degrades to "no context card", never to "wrong context" or "failed call".

---

## 2.3 Endpoint B — dispatcher page and viewing sessions

```http
GET /p/kQ7xR2mNp8vT4wYzB6cD1fH5jL9sA0eG_uZ3Xq2Mn7Ko HTTP/1.1
Host: dispatch.654global.example
```

### First load

- Returns the dispatcher context page (HTML) rendered **from the record bound to the token** — the page performs no further lookups and exposes no other identifiers.
- Valid for **15 minutes** from mint **[Approved]**; `expiresAt` in the A response is authoritative.
- On successful first render the URL token is **consumed as a mint credential**: it can never mint another viewing session, and its remaining validity is bounded — it never becomes indefinitely reusable.
- **Source-IP allowlist:** the request must originate from an approved dispatcher egress IP (office egress, or the VPN/proxy egress used by remote dispatchers — see 03 §3.4a). Disallowed sources receive the neutral error page with no content.

### Refresh / reopen during the authorized viewing session

Dispatchers realistically refresh the page or reopen it after unlocking their screen. The design distinguishes the one-time *mint token* (in the URL) from a *viewing session*:

1. **Preferred — cookie-bound viewing session:** the first render consumes the URL token and sets a `HttpOnly; Secure; SameSite=Lax` session cookie bound to the same record. Refreshes and tab reopens within the same browser profile present the cookie, not the URL, and re-render the record. The session cookie expires at the same absolute time as the mint (`expiresAt`, ≤ 15 min) — a session can never outlive the mint or be renewed.
   - *Iframe caveat:* if the page is displayed inside MAX's contact panel, the cookie may be treated as third-party and blocked by browser policy. In that case the fallback below applies automatically.
2. **Fallback — bounded grace window (iframe-safe, cookie-free):** the first render consumes the mint, and the same URL token is accepted for **repeat reads for up to 5 minutes or until the mint expiry, whichever is first**. Reads are idempotent (the record never changes after bridging, except terminal status), so repeated presentation of the token during grace cannot expose anything new. After the grace window any load returns `410 Gone`.
3. The active mode is a service-side decision per deployment (based on the MAX/POPURL embedding mode confirmed in Q4) — the CXone script does not change.

### Every response

- Headers: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, plus iframe/CSP constraints if the page is embedded in the MAX contact panel (see 03 §3.4).
- An expired, unknown, or fully consumed token — or a request from a non-allowlisted source IP — renders a neutral error page, identical for all failure modes; no clues about validity state beyond "this context link is no longer available."
- **No bearer tokens or identifiers beyond the opaque token ever appear in the URL**, and the viewing cookie (if used) is never exposed to script.

---

## 2.4 Endpoint C — internal correlation write (gateway actor → service)

Never exposed to CXone or browsers; authenticated with the function's existing `TOOLS_AUTH_SECRET` pattern (same as the assistant tools in `assistant.tools.phaseB.json`).

The actor writes in stages, matching its lifecycle (doc 01 §1.4.1) — **create early, update on settle**:

**1) Create — at dial acceptance:**

```json
POST /api/v1/context/sessions
{
  "assistantCallControlId": "a1c-8f22…",
  "gatewayCallerCallControlId": "gw-4b91…",
  "callSessionId": "sess-3f10…",
  "dialedAt": "2026-11-24T19:02:24.100Z",
  "callerNumber": "+17025550142",
  "transferDnis": "+18555550100",
  "transferPath": "dedicated",
  "status": "dialing",
  "expiresAt": "2026-11-24T19:02:51Z"
}
```

**2) Update — at RC-leg answer (the matching anchor):**

```json
PATCH /api/v1/context/sessions/{recordRef}
{
  "rcCallControlId": "rc-77d0…",
  "rcAnsweredAt": "2026-11-24T19:02:38.412Z",
  "status": "navigating"
}
```

**3) Update — at gateway settle:**

```json
PATCH /api/v1/context/sessions/{recordRef}
{ "status": "bridged", "bridgedAt": "2026-11-24T19:02:44.900Z" }
```

(Values fictional. The AI context snapshot — flight, reservation, driver, escalation reason, notes — is written by the conversation (Phase 1) and joined to the correlation record by `gatewayCallerCallControlId`; the mint response returns the merged context. The field set mirrors what the assistant's tools already return — see `src/tools/find-crew-trip.ts` and `get_trip_status.ts`. `transferPath` is `"dedicated"` for the future primary path and `"main_ivr_fallback"` when the gateway's existing fallback transfer was used.)

Responses: `202 { "recordRef": "ctx_01J9F4A7Q2" }`. Failures here are logged and never affect the call: the transfer is already in progress and completes regardless.

---

## 2.5 End-to-end worked example (fictional, dedicated-number path)

1. **19:01:12** — Crew member at CLT calls +1 480 536 7303. AI resolves trip `MVX-418292` (AA2847, curbside Door 2). Context snapshot written.
2. **19:02:20** — Caller asks for a human. Assistant transfers to the gateway with `X-Caller-Number: +17025550142`.
3. **19:02:24** — Gateway dials the **dedicated dispatch number**; correlation record **created** (`dialedAt`, `transferDnis`, status `dialing`).
4. **19:02:32** — RC leg answers; record **updated** (`rcAnsweredAt`, status `navigating`) — context is now matchable. No IVR, no DTMF: the call enters the Live Dispatch queue directly.
5. **19:02:36** — CXone creates the contact (DNIS = dedicated number, ANI `+17025550142`). Studio script runs at routing.
6. **19:02:36** — Studio POSTs to A with `dnis` + `ani` + `contactCreatedAt` 19:02:36 (within the ±180 s window of `rcAnsweredAt` 19:02:32). All four signals match. Server mints the token and returns the URL.
7. **19:02:38** — Gateway bridge completes; record updated to `bridged` (no impact on the already-minted token).
8. **19:02:38** — POPURL opens the context page in MAX; dispatcher sees flight, pickup spot, driver ETA, and the escalation reason before/while answering.
9. **19:17:36** — Token (and any viewing session) expires; first render already consumed the mint. No residual PII in any browser history, only the opaque token string.
10. **19:02:36 + 24 h** — Correlation record and context auto-purged.

*Fallback example:* if the dedicated dial failed at 19:02:24, the gateway transfers the caller to the main IVR (+1 850 574 2312) exactly as today; the caller (or the existing automation) presses 2. The record's `transferPath` becomes `"main_ivr_fallback"`, and since the contact arrives with the main-line DNIS, the pop script never runs — the call is handled exactly as it is in production today, and the dispatcher converses normally.

---

## 2.6 Error-handling matrix (dispatcher experience)

| Condition | HTTP | Studio behavior | Dispatcher sees |
|---|---|---|---|
| Unique match (all four signals) | 200 | POPURL the `url` | Context page |
| No AI record (call came in without AI involvement, expired, etc.) | 404 | Retry once if contact is < 15 s old, then suppress pop | Normal call, no pop |
| Same ANI twice in window (ambiguous) | 409 | Suppress pop, log server-side | Normal call, no pop |
| Contact not on the dedicated dispatch DNIS | 403 | Suppress pop (only reachable if script misrouted) | Normal call, no pop |
| Service down / timeout | — | Suppression branch (2 s timeout) | Normal call, no pop |
| Token expired or already used | 410 at page | n/a | Neutral "link expired" page |
| Non-allowlisted source IP (page) | 403 at page | n/a | Neutral error page |
| Bad credential | 401 | Suppression branch + alert | Normal call, no pop |

**Principle: every failure path is identical to the current production experience.** The screen pop is strictly additive; nothing in this design can route, delay, or drop a call.
