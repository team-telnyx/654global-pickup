# 4. RingCentral Planning & Professional Services — Questions and Status

**Revision 2 (2026-11-24):** updated for the dedicated dispatch number, MAX, and IP allowlisting. Josh is currently checking the actual ANI and timestamps recorded in **CXone Contact History** — those results feed Q1/Q2.

---

## Confirmed by 654Global (design approvals — no further validation needed)

| Requirement | Status |
|---|---|
| Screen-pop direction accepted (Cohen) | **Approved** |
| Dedicated RingCentral number routing directly to Live Dispatch — primary transfer path; existing main-line IVR + DTMF Option 2 preserved as fallback | **Approved (design)** |
| Screen-pop workflow scoped to AI transfers through the dedicated number only; no pops for regular main-line crew calls | **Approved (design)** |
| Source-IP allowlisting required for the dispatcher context page (654Global provides approved egress IPs) | **Approved (requirement)** |
| 654Global-owned production subdomain pointing at the hosted context service, with TLS/HTTPS + DNS/certificate configuration | **Approved (requirement)** |
| Screen-pop link validity: **15 minutes** | **Approved** |
| Call-context retention: **maximum 24 hours**, with secure server-side deletion/expiry | **Approved** |
| Masked caller numbers in audit logs (per doc 03 §3.7) | **Approved** |
| Dispatchers use **NICE CXone MAX** | **Confirmed** |

All items above are design decisions — none are implemented or deployed.

---

## Critical path — requires RingCentral PS validation

**Q1 — ANI preservation on transferred calls.**
Our gateway transfers the call into RingCentral with the crew member's original number as caller ID (verified working at the RingCentral boundary). Can you confirm the ANI that reaches the CXone contact (`ANI` / `e164ANI` in Studio) equals the original caller's number — and is not rewritten to a RingCentral trunk number on the RC→CXone path? *(Josh is checking CXone Contact History; a live transfer trace will confirm.)*

**Q2 — Contact creation timestamp vs. RC answer.**
Which Studio variable carries the contact's creation/routing timestamp, and what clock/timezone does it use? We match on a ±180-second window around that timestamp; the CXone Contact History data Josh is collecting will help calibrate the window. *(Pending Josh's data.)*

**Q3 — Dedicated dispatch number: provisioning and DNIS survival.**
(a) RingCentral provisions the dedicated Live Dispatch number and its routing (no IVR — direct to the Live Dispatch queue). (b) **Confirm the DNIS that reaches the CXone contact is the dedicated number itself** — not an internal RC forwarding/trunk number — and that distinct DNIS survives RingCentral's internal routing into CXone. Until confirmed with a live trace, do not rely on DNIS for scoping or reporting.

**Q4 — Screen-pop mechanics in MAX.**
654Global dispatchers use **MAX**. Confirm the preferred `POPURL` `PopDestination` (Default / ContactPanel / Popout) for MAX, and that a ContactPanel pop requires iframe-format pages (we serve an iframe-safe page). If iframed: can the popped page set a short-lived session cookie inside MAX, or should we rely on our cookie-free bounded grace window?

**Q5 — Credential storage.**
Is Integration Hub available on this tenant for storing the context-service bearer token? If not, confirm the acceptable alternative (REST API action `Headers`) and any tenant policy on credentials in scripts.

**Q6 — Studio/API egress IP ranges.**
What are the published egress IP ranges for CXone Studio script-execution (the mint endpoint will allowlist them)? Are there proxy requirements for outbound REST calls from Studio scripts?

## Refinement

**Q7 — Dedicated point of contact and script.** When the dedicated number is provisioned, does RingCentral create the point of contact / inbound phone script for it (with REQAGENT etc.), and can the existing main-line script remain untouched?

**Q8 — Agent-transfer behavior.** If a Live Dispatch call is transferred between agents, should the pop open again for the second agent? (`CachePopURL` exists; with our one-mint token the second pop would show "expired". We can support a short grace-window re-issue if transfers are common.)

**Q9 — Correlation passthrough.** Does the RC→CXone path support any data passthrough (SIP headers, user-to-user info, or call attributes) that could carry a session ID end-to-end? That would let us replace timestamp matching with an exact identifier (not required — a nice-to-have).

**Q10 — Pop timing/latency.** Confirm that a ≤2 s REST call in the pre-routing script is acceptable, and where the pop appears relative to ring/answer in MAX.

**Q11 — Custom screen pops setting.** Should the skill-level "Use Custom Screen Pops" setting be enabled in place of (or alongside) the script-level POPURL approach on this tenant?

**Q12 — Named-agent access (fallback for IP allowlisting).** If IP allowlisting proves impractical for remote dispatchers (no VPN), is CXone SSO / an identity-aware proxy available so the context page can require CXone authentication instead? (See doc 03 §3.4a.)

**Q13 — Compliance constraints.** Any customer-specific retention or data-handling constraints beyond the approved max-24 h retention / 30-day audit logs?

**Q14 — Remote dispatcher network paths.** Confirm remote dispatchers' egress path (VPN concentrator IPs, or ISP-direct) so the page-tier allowlist can be defined; or confirm the SSO alternative in Q12 will be used.

---

## Minimum requirements from 654Global to proceed

1. **Provide the dedicated dispatch number** (and its intended routing) once available — the gateway's dial target and DNIS scoping depend on it.
2. **Provide approved egress IP addresses** (office, VPN concentrators, proxies) for the page-tier allowlist.
3. **Confirm the production subdomain** to be used (654Global-owned) and who owns DNS/TLS issuance.
4. **Josh's CXone Contact History data** (actual ANI + timestamps on transferred calls) to validate Q1/Q2 before any build.
5. RingCentral PS engagement scheduled for the Studio changes (Q3–Q6 answered, script work for the dedicated point of contact).
6. Agreement that implementation only begins after this package is reviewed and approved — no changes to the working Phase B transfer flow are included in this proposal.

## Remaining dependencies (summary)

| Dependency | Owner | Blocks |
|---|---|---|
| Dedicated dispatch number | 654Global / RingCentral | Primary path, DNIS scoping, reporting |
| DNIS survival through RC routing (Q3) | RingCentral PS | Pop scoping + AI-transfer reporting |
| ANI + timestamp reality check (Q1/Q2) | Josh (in progress) | Matching window calibration |
| MAX POPURL/iframe/cookie behavior (Q4) | RingCentral PS | Page embedding + viewing-session mode |
| Studio egress ranges (Q6) | RingCentral PS | Mint-endpoint allowlist |
| Dispatcher egress IPs (Q14) | 654Global | Page-tier allowlist |
| Integration Hub availability (Q5) | RingCentral PS | Credential storage method |
| Subdomain + TLS (hosting) | 654Global | Service deployment |
