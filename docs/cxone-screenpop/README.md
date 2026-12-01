# 654Global — NICE CXone Screen-Pop Integration Package

**Prepared for:** Josh @ 654Global (to share with RingCentral Planning & Professional Services)
**Status:** Design & mockup only — nothing here is deployed, and no production systems have been changed.
**Revision:** 2 — updated per Cohen's review feedback (dedicated dispatch number, IP allowlisting, hosting/retention approvals, MAX).
**Date:** 2026-11-24

---

## Contents

| File | Purpose |
|---|---|
| `01-technical-integration-spec.md` | Architecture, data flow, Telnyx vs. CXone responsibilities, call matching, Studio configuration approach |
| `02-url-and-api-design.md` | Proposed URL formats, request/response payloads, matching rules, error handling |
| `03-security-and-retention.md` | Access control, IP allowlisting, token design, retention/cleanup, logging |
| `04-questions-for-ringcentral.md` | Confirmation questions for RingCentral PS + confirmed requirements and dependencies |
| `sample-context-payload.json` | Illustrative context record (fictional data) as the API design references it |
| `dispatcher-context-mockup.html` | Standalone HTML mockup of the dispatcher context page (fictional data only) |

Open `dispatcher-context-mockup.html` in any browser to preview the page dispatchers would see.

---

## One-paragraph summary

When a crew member asks the Telnyx AI assistant for a human, today the assistant transfers the call to a private Telnyx gateway that silently navigates RingCentral's IVR (Option 2) and bridges the caller to live dispatch with the **caller's original phone number preserved as caller ID** (verified working — Step 5B). This package proposes a screen-pop layer on top of that flow, with one planned change on the telephony side: the gateway will dial a **future dedicated dispatch number** that routes directly to the Live Dispatch queue — no IVR, no DTMF in the primary path. The existing main-line IVR + DTMF Option 2 behavior is preserved in full as the fallback path. During the AI conversation the structured call context (flight, airport, pickup, reservation, driver/ETA, escalation reason) is saved against an internal correlation record, published as the gateway dials, so it is always in place before the CXone contact exists. The screen-pop workflow exists **only** on the dedicated number's CXone point of contact (scoped by DNIS), so regular crew calls on the main line never trigger it. Studio on MAX matches the call using transfer DNIS + original caller ANI + contact timestamp + CXone Contact ID — fail-closed: no pop if the match is missing or ambiguous — and mints a short-lived, opaque reference (`https://dispatch.654global.example/p/{secure-token}` — placeholder host, not deployed). The browser URL contains only an opaque token. **Approved by 654Global:** 15-minute link validity, maximum 24-hour context retention, 654Global-owned subdomain, masked caller numbers in audit logs, source-IP allowlisting on the dispatcher page. Concurrent calls from the same number are handled safely: if a match is ambiguous, the pop is suppressed rather than showing the wrong caller's data.

## What is NOT in this package

- No production code changes. The existing Phase B gateway (`src/voice/dispatch-handoff.ts`), caller-ID passthrough, filler audio, DTMF Option 2 (fallback path), bridging, and Step 5A / Guide v2 behavior are untouched.
- No number provisioning, no hosting setup, no live context storage, API endpoints, or screen-pop deployment. Everything in documents 01–03 is a design proposal pending this review and the RingCentral PS engagement.
- No real customer or crew data anywhere in this package.
