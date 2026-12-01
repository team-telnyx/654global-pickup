# 3. Security & Retention Proposal

**Revision 2 (2026-11-24):** adds source-IP allowlisting (dispatcher page + Studio/API tiers), the 654Global-owned subdomain hosting requirement, and the **[Approved]** retention/expiry values from Cohen's review.

> Items marked **[Approved]** are confirmed design requirements from 654Global — not deployed functionality. Implementation follows approval of this package and the RingCentral PS engagement.

---

## 3.1 Threat model (what we are protecting against)

| Risk | Mitigation (section) |
|---|---|
| A third party obtaining a context URL sees crew/trip data | Opaque token + 15-min expiry + one-mint-per-token (3.2, 3.3) |
| Wrong dispatcher sees another caller's context | Server-side matching on all four signals; ambiguous match suppresses the pop (3.3) |
| Sensitive data leaking via browser history / referrer / proxies | No PII in URLs; `no-store`, `no-referrer` (3.4) |
| Credential theft from Studio scripts | Integration Hub (never plain-text in scripts) (3.5) |
| Token replay after expiry | One-mint-per-token + expiry-aligned viewing session (3.2) |
| Network-level access to the context service | Source-IP allowlists: dispatcher egress for the page, Studio/NICE egress for the mint API (3.4a) |
| Excessive retention of call data | Max 24 h TTL + purge-on-completion **[Approved]** (3.6) |
| Over-logging of PII | Masked caller numbers in audit logs **[Approved]** (3.7) |

---

## 3.2 Token design

- **Opaque, unguessable**: 32 random bytes from a CSPRNG, base64url-encoded. Not derivable from ANI, DNIS, flight number, reservation ID, or timestamps; no sequential or encoded components.
- **Validity**: 15 minutes from mint **[Approved]**. The pop fires at CXone routing — seconds after the call arrives — so 15 minutes is generous; the service can accept 5–10 minutes if RingCentral PS prefers.
- **One mint per token**: the first successful page render consumes the mint — the token can never start a new viewing session, be re-issued, or be traded across records. This closes the mint-replay path.
- **Authorized refresh / reopen**: within the consuming browser, refreshes and tab reopens re-render the record via a cookie-bound viewing session (`HttpOnly; Secure`, expires at the mint's `expiresAt` — a session can never outlive or extend the mint) or, where cookie policy blocks it (e.g., MAX contact-panel iframe), via a **bounded 5-minute idempotent grace window** on the same token. Both paths end at the same hard stop; nothing is indefinitely reusable (doc 02 §2.3).
- **Bound to one record and one CXone contact**: the mint request carries `contactId`; the token can only ever resolve the correlation record it was issued for. It cannot enumerate other records, and there is no list/lookup endpoint reachable with a token.
- **No data in the token**: it is a random index into server-side storage. The URL therefore contains exactly one opaque string and nothing else.

---

## 3.3 Access control and lookup isolation

- **Two trust boundaries, deliberately separate**:
  1. **Studio → context service (mint):** authenticated with a dedicated bearer credential scoped to one action (`mint pop token`) and one skill (`654LiveDispatch`), plus source-IP allowlisting of NICE/Studio egress (3.4a). The service rejects mint requests citing any other skill or DNIS.
  2. **Dispatcher → context page:** no CXone login is required in the base design; the token *is* the capability, and the page additionally requires an approved source-IP (3.4a). If IP allowlisting proves impractical for remote dispatchers, the **CXone-login-based alternative** in §3.4a applies.
- **Lookup isolation:** the page render resolves only the bound record. There is no path from a token to other callers' data, and no search-by-ANI endpoint exposed to the browser tier.
- **Concurrent-call correctness:** ambiguity is resolved by suppression (409), never by "best guess". A dispatcher who receives no pop simply takes the call as they do today.
- **Rate limiting:** mint endpoint limited per credential and per source IP; page endpoint limited per token and per allowlisted source. Automated probing gains nothing: unknown tokens from any source return an identical neutral response with no timing or content differentiation.

---

## 3.4 Transport and browser hardening

- TLS 1.2+ everywhere; HTTPS enforced; HSTS on the **654Global-owned production subdomain [Approved]** (the placeholder `dispatch.654global.example` in this package).
- Page responses: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` (so the opaque token is not leaked via referrer to any third-party assets — the mockup page uses zero external assets for this reason).
- The page renders inside **MAX**; if it is displayed in the contact panel it must permit framing from NICE's agent-application origins: `Content-Security-Policy: frame-ancestors 'self' https://*.nice-incontact.com` (exact origins ❓ Q4/Q11) — never `frame-ancestors *`.
- No third-party scripts, fonts, or CDNs on the context page (keeps the page self-contained and prevents incidental data egress).
- Viewing-session cookie (where used): `HttpOnly`, `Secure`, `SameSite=Lax` when opened as a top-level tab; if the pop renders inside the MAX contact panel and third-party cookies are blocked by browser policy, the service automatically falls back to the bounded grace window (doc 02 §2.3) — no cookie data is ever required to reach the page content, and the URL never gains parameters to compensate.
- Web client traffic never sees the mint endpoint; Studio's credential is never exposed to a browser.

### 3.4a Source-IP allowlisting [Approved — requirement; design below]

654Global will provide approved egress IP addresses. Two distinct tiers must be allowed for separately:

| Tier | Traffic | Source | Allowlist |
|---|---|---|---|
| **Page tier** — `GET /p/{token}` | Dispatcher browser / MAX iframe loads | The dispatcher's browser, not NICE's platform | Office egress IP(s); VPN concentrator egress for remote dispatchers; corporate proxy egress where used |
| **API tier** — `POST /api/v1/pop/token` | CXone Studio script executing the mint | The NICE CXone platform's script-execution egress (published ranges ❓ Q6) | NICE egress ranges (verify with RC PS), or bearer-credential-only if ranges are unavailable |

**MAX iframe implication:** when POPURL opens the page inside MAX (contact panel or app space), the page is fetched by the *dispatcher's browser*, so the applicable allowlist is the dispatcher's egress path — not NICE's datacenter ranges. Studio/API allowlisting stays separate on the mint endpoint.

**Remote agents, VPNs, and proxies:** dispatchers working remotely appear from the VPN concentrator's egress IP (or their ISP's, if no VPN). Design options, in order of preference:
1. All dispatchers connect through 654Global's VPN → single allowlist entry per concentrator (simplest, recommended).
2. Per-dispatcher allowlist maintenance → operationally heavy; only if VPN is unavailable.
3. **Fallback — CXone-login-based authentication**: if IP allowlisting is impractical (e.g., many remote dispatchers without VPN), restrict the page behind CXone SSO / an identity-aware proxy so only authenticated CXone agents can render it (Q12). The token and bearer auth remain in all cases; the IP allowlist is an additional layer, not a replacement for authentication.

---

## 3.5 Credential handling on the CXone side

- **Preferred:** store the context-service credential in **CXone Integration Hub** (NICE's documented secure store) and reference it from the REST API action — this avoids plain-text secrets inside Studio scripts.
- **Fallback:** REST API action `Headers` property — NICE's own guidance notes that inline headers leave credentials as plain text in the script. If this path is chosen, the credential should be a low-value, rotation-friendly token limited to the mint action (❓ confirm with RingCentral PS which method they support for this tenant).
- Rotation: at least every 90 days and immediately on any suspicion of compromise; the service should support two concurrent valid credentials for zero-downtime rotation.

---

## 3.6 Retention and deletion [Approved — max 24-hour retention]

| Data | Location | Retention | Deletion |
|---|---|---|---|
| Correlation + AI context record | Context service storage | **Max 24 h [Approved]** | Automatic TTL purge; additionally deleted when the call is completed and the pop has been served or expired |
| Pop token + viewing session | Context service | Same 24 h ceiling; session never outlives the 15-min mint **[Approved]** | Purged with the record |
| Studio-side copy | CXone script variables | Call-scoped (Studio variables live with the contact) | Nothing persisted by the script |
| Access/audit logs | Context service | 30 days (proposal) | Automatic; contents per 3.7 |

The 24-hour figure matches the retention already used for per-call voice state in this project (`VOICE_KV` TTL), keeping the system's overall data posture consistent. Deletion is by TTL expiry **and** prompt purge on call completion; expiration and deletion are enforced server-side, so a caller's context cannot outlive the approved window under any failure mode.

---

## 3.7 Logging without sensitive detail [Approved — masked caller numbers]

Log lines contain: event type, `recordRef`, `contactId`, outcome (`minted` / `suppressed-404` / `suppressed-409` / `expired` / `consumed` / `rejected-dnis` / `blocked-ip`), timestamps, and credential ID. They never contain: full ANI (mask to last 4, or store a keyed hash), DNIS (static and non-sensitive, but only the dedicated number appears), flight numbers, reservation IDs, passenger names, or conversation content. This keeps logs useful for support and auditing while removing PII from the highest-copiness, longest-lived data tier.

---

## 3.8 Recommendations summary

1. **Keep** 15-minute validity **[Approved]**; make it configurable, default 15 min.
2. **Keep** maximum 24-hour retention **[Approved]**; purge-on-completion as a courtesy plus hard TTL as the guarantee; secure server-side deletion on expiry **[Approved]**.
3. **Mask caller numbers in audit logs** per §3.7 **[Approved]**.
4. **Enforce one mint per token** with a bounded viewing session for refreshes — closes the practical replay path while surviving normal dispatcher behavior.
5. **Source-IP allowlists** on both tiers (dispatcher egress for the page, NICE/Studio egress for the mint API), with the CXone-login fallback for remote dispatchers (§3.4a).
6. **Suppress on ambiguity** — the safety property that makes multi-signal matching acceptable.
7. **Use Integration Hub** for the Studio credential; if unavailable, use a narrowly-scoped, rotating token.
8. **Additional controls worth having** (not blockers): per-credential rate limits, alerting on repeated 401s and repeated IP-blocks, and a kill switch that disables minting globally (pop silently suppressed) if the context service is ever compromised.

---

## 3.9 Explicitly out of scope for this proposal

- Encrypting context at rest beyond the platform's default storage encryption is assumed; field-level encryption is an option if 654Global's compliance posture requires it (Q13).
- PCI data: none of the collected context involves payment data; the design never collects or displays card information.
