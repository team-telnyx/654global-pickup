# 1. Technical Integration Specification — CXone Dispatcher Context Screen-Pop

**Revision 2 (2026-11-24):** updated per Cohen's feedback — dedicated dispatch number in the primary path (DTMF Option 2 preserved as fallback), IP allowlisting, 654Global-owned subdomain hosting, approved retention values, and NICE CXone MAX as the dispatcher application.

**Status: design proposal — not implemented, not provisioned.**
All CXone capabilities marked ✅ are verified against public NICE documentation. Items marked ❓ require RingCentral Planning & Professional Services confirmation (full list in `04-questions-for-ringcentral.md`). Items marked **[Approved]** are confirmed design requirements from 654Global, not deployed functionality.

---

## 1.1 Current, working architecture (unchanged — preserved as the fallback path)

The live-tested Step 5B flow (files: `src/voice/dispatch-handoff.ts`, `src/voice/routes.ts`, `src/voice/webhook.ts`, `src/native-assistant/assistant.tools.phaseB.json`):

```
Crew member dials 654Global AI number (+1 480 536 7303)
        │
        ▼
Telnyx Native AI Assistant  (find_crew_trip / get_trip_status /
        │                    get_pickup_instructions / confirm_curbside tools)
        │  caller asks for a human
        ▼
Assistant Transfer Tool → sip:dispatch@654global-dispatch.sip.telnyx.com
        │   (custom header X-Caller-Number = caller's verified number)
        ▼
Telnyx Edge gateway (DispatchHandoff actor)
        │   1. answers the caller leg (fast path)
        │   2. speaks warm filler audio — caller never hears the RC IVR
        │   3. privately dials +1 850 574 2312 (RingCentral main line)
        │      FROM = caller's number, diversion-verified → dispatcher sees
        │      the crew member's real number            ← verified end-to-end
        │   4. waits 9.5 s, sends ONE DTMF "2" (Live Dispatch queue)
        │   5. bridges caller + RC leg (filler stopped at the bridge)
        ▼
RingCentral IVR → Live Dispatch queue → NICE CXone contact
```

Key identifiers already available inside the gateway actor:

| Identifier | Source | Notes |
|---|---|---|
| `callerCallControlId` | gateway caller leg | Assistant-transfer leg |
| `rcCallControlId` | RC dial response | The leg that delivers the call into RingCentral/CXone |
| `callSessionId` | RC dial response | Shared session correlation on the Telnyx side |
| `rcAnsweredAt` (epoch ms) | RC leg answer event | The matching time anchor |
| `dialedAt` (epoch ms) | dial acceptance | Safety anchor if the answer event is lost |
| `callerNumber` | `X-Caller-Number` SIP header | Becomes the ANI CXone sees ❓ (Q1) |

**This flow is not modified by this package.** In the revised proposal it becomes the *fallback* path, exactly as it runs today.

---

## 1.2 Proposed architecture (revision 2)

### 1.2.1 Telephony: dedicated dispatch number (primary path)

A future **dedicated RingCentral number** routes directly to the Live Dispatch queue (no IVR menu, no DTMF). 654Global will provide the number; the gateway's dial target changes from the main IVR to the dedicated number:

```
AI transfer → gateway
        │   1. answer caller leg (unchanged)
        │   2. filler audio (unchanged)
        │   3. dial the DEDICATED dispatch number   ← future change (654Global to provide)
        │      FROM = caller's number, diversion-verified (unchanged passthrough)
        │   4. (no DTMF — the call lands directly in the Live Dispatch queue)
        │   5. bridge after a short, tunable delay  ← shorter than today's 9.5 s + 2.5 s
        ▼
RingCentral → Live Dispatch queue → NICE CXone contact (DNIS = dedicated number)
```

- **Fallback:** on dial failure or RC-leg loss, the gateway performs exactly today's fallback — Call-Control transfer of the caller to the main dispatch IVR (+1 850 574 2312) with the existing manual DTMF Option 2 behavior. The private DTMF navigation machinery (Option C) also remains available for main-line use.
- The DTMF Option 2 logic is **removed only from the primary path** of this future flow; nothing in the current implementation is changed.
- The caller experience is unchanged: continuous filler audio until the dispatcher joins.

### 1.2.2 Screen-pop layer (unchanged mechanics, scoped by DNIS)

```
┌─────────────────────────────────────────────────────────────────────┐
│ Phase 1 — DURING the AI call (unchanged call, new background write) │
│                                                                     │
│  AI Assistant conversation                                          │
│    └─> structured context snapshot { flight, airline, airport,      │
│          pickup, reservationId, driver/vehicle/ETA, escalation      │
│          reason, notes, callerNumber, assistantCallControlId }      │
│        └─> persisted (TTL 24 h) keyed by the assistant call         │
└─────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────────────────┐
│ Phase 2 — AT TRANSFER (gateway actor publishes the correlation)      │
│                                                                     │
│  DispatchHandoff actor publishes as early as possible:               │
│    • at dial acceptance (dialedAt, transferDnis recorded)            │
│    • at RC-leg ANSWER (rcAnsweredAt) → CORRELATION RECORD matchable  │
│      with status "navigating" — with the dedicated number the contact│
│      is created within seconds of the answer, and the record already │
│      exists (published at dial acceptance, before the answer)        │
│    • updated at bridge ("bridged") or fallback ("fallback")          │
│    (no code changes to dial/DTMF/bridge logic — writes happen        │
│     alongside existing bookkeeping, never ahead of call actions)     │
└─────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────────────────┐
│ Phase 3 — AT CXone ROUTING (dedicated-number point of contact only) │
│                                                                     │
│  Contact arrives with DNIS = dedicated dispatch number               │
│    └─ SNIPPET: gather { e164DNIS, e164ANI, contact time, contactId } │
│    └─ REST API action:                                               │
│         POST https://dispatch.654global.example/api/v1/pop/token     │
│         Authorization: Bearer <credential from Integration Hub>       │
│         body: { dnis, ani, contactCreatedAt, contactId, skill }      │
│    └─ service matches on ALL FOUR signals (DNIS + ANI + timestamp +  │
│       contact ID) and validates the DNIS is the dedicated number;    │
│       mints a one-time opaque token                                  │
│         { "match":"unique", "url":"…/p/kQ7…", … }                    │
│    └─ Success branch → POPURL opens the dispatcher context page      │
│    └─ Error/404/409 branches → pop suppressed; call routes normally  │
│                                                                     │
│  Main-line IVR contacts (DNIS = main dispatch line): separate        │
│  point of contact / script with NO pop logic — identical behavior    │
│  to today, for every call, including AI fallback calls.              │
└─────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────────────────┐
│ Phase 4 — DISPATCHER VIEW (MAX)                                     │
│                                                                     │
│  MAX loads the popped page (contact panel / tab) → context rendered │
│  from the token; the URL holds NO identifying data beyond the       │
│  opaque token; expires in 15 min (one mint per token; refreshes     │
│  handled by a bounded viewing session). Page access requires an     │
│  approved source-IP allowlist (dispatcher egress) plus the token.   │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 1.3 Responsibility split

### Telnyx side (654Global / this repository)

1. **Context collection.** The assistant conversation already gathers structured trip data via its existing tools (`find_crew_trip`, `get_trip_status`, `get_pickup_instructions`, `confirm_curbside`). A snapshot of those fields — plus the caller's number and the assistant call identifiers — is written to short-lived storage (KV with 24 h TTL, same pattern as `VOICE_KV`).
2. **Correlation publish.** The `DispatchHandoff` actor already owns both legs and their timestamps. The correlation record is created at **dial acceptance** and updated at **RC-leg answer** (the matching anchor), then updated at bridge/fallback settlement. With the dedicated number, the record is published at dial acceptance — *before* the RC leg even answers — so the record always exists before any CXone contact can be created for this call. The record carries `transferDnis` and `transferPath` (`dedicated` vs `main_ivr_fallback`) so matching can scope pops to AI transfers through the dedicated line.
3. **Context service (future implementation).** A bearer-protected REST surface on a **654Global-owned subdomain** pointing at the hosted service **[Approved — hosting requirement]**: DNS + TLS certificate configuration, HTTPS enforced, HSTS. Exposing:
   - internal write endpoint (gateway actor only), and
   - the CXone-facing `POST /api/v1/pop/token` token-minting endpoint (IP-allowlisted to NICE/Studio egress), and
   - the dispatcher page `GET /p/{token}` (IP-allowlisted to dispatcher egress).
   These are **proposals only** (`02-url-and-api-design.md`); nothing is built yet.
4. **Data lifecycle.** Maximum **24-hour retention [Approved]**, automatic TTL purge, deletion on call completion; audit logging with **masked caller numbers [Approved]** (`03-security-and-retention.md`).
5. **Dedicated dial** (future): when 654Global provides the dedicated dispatch number, the gateway's dial target changes and the DTMF step is skipped on the primary path. Provisioning is 654Global/RingCentral's action; no gateway change happens until then.

### NICE CXone / RingCentral side

1. **Studio script change** on the **dedicated dispatch number's point of contact only** (Live Dispatch skill): SNIPPET + REST API action + POPURL, with error-branch suppression. The main-line point of contact keeps the existing script with no pop logic.
2. **Credential storage** for the context-service bearer token (Integration Hub preferred; REST API action headers otherwise) ❓.
3. **MAX compatibility**: confirm POPURL `PopDestination` (ContactPanel / tab / popout) for MAX and the iframe requirement for ContactPanel pops ❓.
4. **Dedicated number provisioning**: RingCentral provisions the dedicated Live Dispatch number and confirms DNIS delivery to CXone (see §1.4.3).

### RingCentral (telephony) side

- Provision the dedicated number and its routing to Live Dispatch; confirm ANI and DNIS as delivered to CXone (§1.4.3) ❓.

---

## 1.4 Call matching across platforms

**The rule: all four matching signals, fail-closed — never ANI alone, never a guess.**

| Signal | Source | Verified? |
|---|---|---|
| **Transfer DNIS** | Studio `DNIS` / `e164DNIS` (✅ pre-defined) — must equal the dedicated dispatch number; also validated server-side against the record's `transferDnis` | ❓ survival through RC internal routing (Q3) |
| **Original caller ANI** | Studio `ANI` / `e164ANI` (✅ pre-defined) — must equal the record's `callerNumber` | ❓ RC→CXone preservation (Q1; Josh is checking CXone Contact History) |
| **Contact timestamp** | Contact creation/routing time (variable name to confirm ❓, Q2; Josh pulling actual values) | within ±180 s of the record's time anchor |
| **CXone Contact ID** | Studio `contactid` (✅) | recorded at mint; binds the token |

| Step | Mechanism |
|---|---|
| 1 | Gateway dials the **dedicated dispatch number** from the caller's number (verified caller-ID passthrough, already in production). The DNIS CXone observes should therefore be the dedicated number ❓ **must be confirmed — in some RC→CXone configurations the DNIS can be rewritten to an RC forwarding-trunk number on the RC→CXone path.** |
| 2 | Studio (dedicated point of contact) reads `e164DNIS`, `e164ANI`, contact creation timestamp, and `contactId` |
| 3 | Context service selects correlation records where **all four** signals agree: `transferDnis == dnis`, `callerNumber == ani`, time anchor (`rcAnsweredAt`, else `dialedAt`) inside the ±180 s window around `contactCreatedAt`, and the `contactId` is recorded at mint. Only unconsumed records within the 24 h TTL qualify. |
| 4 | Outcome: **exactly one** candidate passing all checks → mint token; **any zero-or-many outcome** → pop suppressed (`404`/`409`); call proceeds exactly as today. Fail-closed: **no pop if the match is missing or ambiguous.** |

### 1.4.1 Correlation record lifecycle (timing guarantee)

| State | Set when | Contents available |
|---|---|---|
| `dialing` | Dial accepted by Telnyx (`dialedAt`, `transferDnis` recorded) | `callerNumber`, `dialedAt`, `callSessionId`, `transferDnis` |
| `navigating` | RC leg **answers** (`rcAnsweredAt` recorded) | + `rcCallControlId`, `rcAnsweredAt` |
| `bridged` / `fallback` | Gateway settle bookkeeping (already in production) | terminal status |

**Why publishing happens before the RC answer.** The correlation record is written at dial acceptance — before the RC leg even starts ringing — so it exists before any CXone contact for this call can be created. With the dedicated number the CXone contact is created within seconds of the RC-leg answer (no 9.5 s IVR dwell), which makes dial-acceptance publication the comfortable primary guarantee. The residual risk (a lost answer event) is covered by the `dialedAt` anchor, and a Studio-side single retry (below) covers any remaining sliver.

### 1.4.2 Race and residual-failure handling

- **Record always present:** dial-acceptance publication precedes the RC answer by construction (the dial must be accepted before a leg can answer).
- **Studio retry:** on a `404` from a *fresh* contact (created < 15 s ago), the script waits ~1.5 s and retries the mint exactly once. A second 404 (or an older contact) suppresses the pop immediately. This bounds worst-case added latency at ~2 s.
- **Never a guess:** any remaining doubt (zero or multiple candidates, wrong DNIS, stale record) is a suppressed pop, not a best guess.

**Concurrent-call safety.** Two crew members can share a phone (crew rooms, airline lines). DNIS narrows the candidate set to AI transfers through the dedicated line; the time window plus the gateway's own `rcCallControlId`/`callSessionId` correlation makes false matches structurally unlikely; and the fail-closed 409 rule makes any residual ambiguity harmless. Per-call one-mint tokens additionally prevent a stale page from being re-opened against a different call.

### 1.4.3 Reporting: DNIS as the AI-transfer marker

Once the dedicated number exists, **every call presented to CXone with DNIS = dedicated dispatch number is, by construction, an AI transfer** (the only dialer of that number is the gateway). This gives 654Global clean CXone reporting:

- **Reports/dashboards:** CXone reporting on the dedicated number's skill/point of contact isolates AI-handoff volume, wait time, and handled outcomes without touching main-line statistics.
- **Pop scoping:** the pop script exists only on the dedicated point of contact; the main-line script never triggers pops for regular crew calls.
- **Verification required:** the dedicated DNIS must survive RingCentral's internal routing into CXone unchanged (i.e., the CXone contact's DNIS is the dedicated number, not an internal RC forwarding/trunk number). ❓ Q3 — do not rely on DNIS for reporting or scoping until confirmed with a live trace.

---

## 1.5 Recommended Studio configuration approach

✅ **Verified Studio capabilities** (public NICE documentation):

- `POPURL` action — opens a URL for the receiving agent; `URL` property accepts Studio variables; `PopDestination` (Default / ContactPanel / Popout); `CachePopURL` controls behavior across agent transfers; ContactPanel pop requires an iframe-friendly page.
- `REQAGENT` action — `Screen Pop Source` property (Default / OnPage / Custom URL) pops when the contact is routed to the agent; variables can be appended to the URL (via `Assign` with `ScreenPop=True`).
- `REST API` action — synchronous HTTP calls with `Verb`, `Service Address` (variable substitution supported), `Headers` (JSON), `Parameters`, and output `resultSet` / `errorArgList`, with Success / Error / Failure / InvalidInput / Throttle / Default branches.
- `SNIPPET` action — variable building, dynamic data objects, `asjson()`.
- Pre-defined variables — `ANI`, `e164ANI`, `e164DNIS`, `DNIS`, `__Skill`, `__SkillName`, `contactid`.
- ACD skill setting — "Use Custom Screen Pops" with a webpage URL and Studio-script custom variables.
- `Integration Hub` — NICE's recommended secure credential store for API authentication in Studio (preferred over plain-text tokens in `Headers`).

❓ **To confirm with RingCentral PS** — proposed script for the **dedicated dispatch number's point of contact** (sequential):

```
BEGIN
  │ (contact arrives on the dedicated dispatch DNIS from the AI gateway)
  ▼
SNIPPET  "Collect correlation inputs"
  dnis         = {e164DNIS}
  ani          = {e164ANI}
  contactId    = {contactid}
  contactStart = <contact creation time variable — confirm name/format>
  ▼
REST API "Mint pop token"        (timeout: 2 s max — voice context)
  POST https://dispatch.654global.example/api/v1/pop/token
  Headers: { "Authorization": "Bearer <Integration-Hub credential>",
             "Content-Type": "application/json" }
  Parameters: {correlation request JSON}
  Branches:
    Success  → next
    Error (404 on a fresh contact, < 15 s old) → WAIT 1.5 s → retry mint ONCE
    Error / Failure / InvalidInput / Throttle / Default → POP-SUPPRESS
  ▼
SNIPPET "Read token response"
  popURL = resultSet.url      (or empty on match:none / ambiguous / wrong DNIS)
  ▼
POPURL "Open dispatcher context"
  URL = popURL ; PopDestination = ContactPanel (per MAX confirmation) ; CachePopURL = Off
  ▼
REQAGENT → Live Dispatch agent skill   (unchanged routing)
```

`POP-SUPPRESS` = a short SNIPPET that clears the pop URL and continues straight to REQAGENT — the dispatcher answers the call exactly as they do today, just without the context card.

**Main-line point of contact:** unchanged script, no pop logic, no REST calls — regular crew calls on the main dispatch IVR (including any caller who reached dispatch without the AI) never see a pop, and AI fallback calls that reach the main line behave exactly as they do today (no pop; the dispatcher handles them conversationally). If 654Global later wants pops for fallback calls too, that is a separate decision and would remain fail-closed (only calls with a gateway-published correlation record can ever match).

**Dispatcher application — NICE CXone MAX [Confirmed by 654Global]:** the pop opens in MAX via POPURL. ContactPanel pop requires an iframe-format page (✅ documented requirement) — the context page is designed to be iframe-safe (no framing restrictions other than a CSP `frame-ancestors` allowlist for NICE origins; see 03 §3.4). Exact PopDestination and iframe behavior in MAX to be confirmed ❓ Q4.

**Latency budget:** the REST call must stay ≤ 2 s (NICE guidance discourages longer waits in voice scripts). The context service is designed for single-digit-hundred-ms responses; total added setup time well under a second, and the pop occurs at routing, i.e., while the call is still ringing at the dispatcher.

---

## 1.6 Limitations and dependencies

1. **Dedicated number must exist first.** The primary path and DNIS-based scoping depend on 654Global provisioning the dedicated RingCentral number. Until then, today's main-line DTMF flow remains the only path — this package changes nothing until the number is provided.
2. **DNIS survival through RC internal routing ❓ (Q3).** If RC rewrites the DNIS on the RC→CXone path, DNIS-based scoping/reporting needs a different mechanism (e.g., routing-rule or skill-based distinction) — to be resolved with RC PS before build.
3. **ANI preservation RC→CXone ❓ (Q1).** Same class of risk as DNIS; Josh is currently pulling actual ANI/timestamp values from CXone Contact History to validate.
4. **No SIP-header tunneling assumed.** A stronger correlation (e.g., passing a session ID in a SIP header or user-to-user info through RC into CXone) would remove the timestamp heuristic entirely, but there is currently no evidence RC supports this for their IVR→CXone path. Listed as a question (Q9), not assumed.
5. **Studio changes are RingCentral PS territory.** All CXone-side configuration (script edits, credentials, agent settings) must be scheduled with RingCentral Planning & Professional Services — this package is the input for that engagement.
6. **MAX pop mechanics ❓ (Q4).** ContactPanel iframe requirement and PopDestination behavior in MAX to be confirmed; the page is built iframe-safe either way.
7. **Egress/network access ❓ (Q6, Q14).** Studio → mint endpoint (NICE egress ranges) and dispatcher browsers → page (office/VPN egress) must be permitted by the IP allowlists; remote-agent access rules per 03 §3.4a.
8. **32 KB response limit** on Studio REST/SNIPPET responses — irrelevant here (token response < 1 KB) but noted for PS awareness.
